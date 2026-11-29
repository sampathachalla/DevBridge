package deployment

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const maxHelperRequestBytes = 2 * 1024 * 1024

var (
	projectPattern   = regexp.MustCompile(`^[a-z0-9-]{1,63}$`)
	releaseIDPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

type helperRequest struct {
	Action      string                 `json:"action"`
	OperationID string                 `json:"operationId"`
	Path        string                 `json:"path,omitempty"`
	Params      map[string]interface{} `json:"params"`
}

type helperResponse struct {
	OK        bool                   `json:"ok"`
	Code      string                 `json:"code,omitempty"`
	Message   string                 `json:"message,omitempty"`
	ReleaseID string                 `json:"releaseId,omitempty"`
	Services  []map[string]string    `json:"services,omitempty"`
	Lines     []string               `json:"lines,omitempty"`
	Result    map[string]interface{} `json:"result,omitempty"`
}

type operationParams struct {
	ProjectID       string            `json:"projectId"`
	Environment     string            `json:"environment"`
	ReleaseID       string            `json:"releaseId"`
	TargetReleaseID string            `json:"targetReleaseId"`
	IdempotencyKey  string            `json:"idempotencyKey"`
	ComposeYAML     string            `json:"composeYaml"`
	ComposeSHA256   string            `json:"composeSha256"`
	Env             map[string]string `json:"env"`
	Strategy        string            `json:"strategy"`
	Service         string            `json:"service"`
	TailLines       int               `json:"tailLines"`
	HealthCheck     healthCheckParams `json:"healthCheck"`
	Migrations      []migrationParams `json:"migrations"`
	Tunnels         []tunnelParams    `json:"tunnels"`
}

type migrationParams struct {
	Service string   `json:"service"`
	Command []string `json:"command"`
}

type tunnelParams struct {
	Service   string `json:"service"`
	Port      int    `json:"port"`
	ServiceID string `json:"serviceId"`
	ClientID  string `json:"clientId"`
	APIURL    string `json:"apiUrl"`
	Token     string `json:"token"`
	Mode      string `json:"mode"`
	Image     string `json:"image"`
}

type healthCheckParams struct {
	Service    string `json:"service"`
	Path       string `json:"path"`
	Port       int    `json:"port"`
	TimeoutSec int    `json:"timeoutSec"`
}

func RunHelper(in io.Reader, out io.Writer, baseDir string) error {
	payload, err := io.ReadAll(io.LimitReader(in, maxHelperRequestBytes+1))
	if err != nil {
		return err
	}
	if len(payload) > maxHelperRequestBytes {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "NOT_ALLOWED", Message: "request exceeds size limit"})
	}

	decoder := json.NewDecoder(strings.NewReader(string(payload)))
	decoder.DisallowUnknownFields()
	var request helperRequest
	if err := decoder.Decode(&request); err != nil {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "NOT_ALLOWED", Message: "invalid request"})
	}
	if err := decoder.Decode(new(interface{})); !errors.Is(err, io.EOF) {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "NOT_ALLOWED", Message: "request must contain one JSON value"})
	}

	if !allowedAction(request.Action) {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "NOT_ALLOWED", Message: "action is not allowed"})
	}
	paramsBytes, err := json.Marshal(request.Params)
	if err != nil {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "NOT_ALLOWED", Message: "invalid operation parameters"})
	}
	var params operationParams
	if err := json.Unmarshal(paramsBytes, &params); err != nil {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "NOT_ALLOWED", Message: "invalid operation parameters"})
	}
	if !projectPattern.MatchString(params.ProjectID) || !projectPattern.MatchString(params.Environment) {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "NOT_ALLOWED", Message: "invalid projectId or environment"})
	}

	root, err := safeRoot(baseDir)
	if err != nil {
		return writeHelperResponse(out, helperResponse{OK: false, Code: "DOCKER_ERROR", Message: "deployment root is unavailable"})
	}
	result, code, message := executeOperation(root, request.Action, params)
	if code != "" {
		return writeHelperResponse(out, helperResponse{OK: false, Code: code, Message: redact(message, params.Env)})
	}
	result.OK = true
	return writeHelperResponse(out, result)
}

func allowedAction(action string) bool {
	switch action {
	case "deploy_compose", "deployment_status", "deployment_logs", "rollback_deployment":
		return true
	default:
		return false
	}
}

func safeRoot(baseDir string) (string, error) {
	if !filepath.IsAbs(baseDir) {
		return "", fmt.Errorf("base directory must be absolute")
	}
	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return "", err
	}
	root, err := filepath.EvalSymlinks(baseDir)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("deployment root is not a directory")
	}
	return root, nil
}

func ensureReleaseDir(root, projectID, environment, releaseID string) (string, error) {
	if !releaseIDPattern.MatchString(releaseID) {
		return "", fmt.Errorf("releaseId must be a UUID")
	}
	dir, err := ensureDirectories(root, projectID, environment, strings.ToLower(releaseID))
	if err != nil {
		return "", err
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(root, realDir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("release path escapes deployment root")
	}
	return realDir, nil
}

func writeHelperResponse(out io.Writer, response helperResponse) error {
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(true)
	return encoder.Encode(response)
}

func idempotencyPath(root string, params operationParams) (string, error) {
	key := strings.TrimSpace(params.IdempotencyKey)
	if key == "" || len(key) > 512 {
		return "", fmt.Errorf("idempotencyKey is required")
	}
	dir, err := ensureDirectories(root, params.ProjectID, params.Environment, ".operations")
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(dir, hex.EncodeToString(sum[:])+".json"), nil
}

func ensureDirectories(root string, segments ...string) (string, error) {
	current := root
	for _, segment := range segments {
		current = filepath.Join(current, segment)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			if err := os.Mkdir(current, 0o700); err != nil && !os.IsExist(err) {
				return "", err
			}
			info, err = os.Lstat(current)
		}
		if err != nil {
			return "", err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", fmt.Errorf("deployment directory contains an unsafe path component")
		}
	}
	return current, nil
}

func validTimeout(seconds int) time.Duration {
	if seconds < 1 {
		seconds = 60
	}
	if seconds > 600 {
		seconds = 600
	}
	return time.Duration(seconds) * time.Second
}
