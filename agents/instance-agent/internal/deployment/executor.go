package deployment

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"
)

type limitedBuffer struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (b *limitedBuffer) Write(value []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	remaining := b.max - len(b.buf)
	if remaining > 0 {
		if len(value) > remaining {
			b.buf = append(b.buf, value[:remaining]...)
		} else {
			b.buf = append(b.buf, value...)
		}
	}
	return len(value), nil
}

func (b *limitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.buf)
}

func executeOperation(root, action string, params operationParams) (helperResponse, string, string) {
	switch action {
	case "deploy_compose":
		return deployCompose(root, params)
	case "deployment_status":
		return deploymentStatus(root, params)
	case "deployment_logs":
		return deploymentLogs(root, params)
	case "rollback_deployment":
		if !releaseIDPattern.MatchString(params.TargetReleaseID) {
			return helperResponse{}, "NOT_ALLOWED", "targetReleaseId must be a UUID"
		}
		params.ReleaseID = strings.ToLower(params.TargetReleaseID)
		return deployCompose(root, params)
	default:
		return helperResponse{}, "NOT_ALLOWED", "action is not allowed"
	}
}

func deployCompose(root string, params operationParams) (helperResponse, string, string) {
	releaseID := strings.ToLower(params.ReleaseID)
	if actionIsRollbackCompose(params) {
		releaseID = strings.ToLower(params.TargetReleaseID)
	}
	if !releaseIDPattern.MatchString(releaseID) {
		return helperResponse{}, "NOT_ALLOWED", "releaseId must be a UUID"
	}
	if params.Strategy != "" && params.Strategy != "recreate" && params.Strategy != "blue-green" {
		return helperResponse{}, "NOT_ALLOWED", "strategy must be recreate or blue-green"
	}
	if err := validateEnv(params.Env); err != nil {
		return helperResponse{}, "NOT_ALLOWED", err.Error()
	}

	resultPath, err := idempotencyPath(root, params)
	if err != nil {
		return helperResponse{}, "NOT_ALLOWED", err.Error()
	}
	lock, cached, code, message := acquireIdempotency(resultPath)
	if code != "" {
		return helperResponse{}, code, message
	}
	if cached != nil {
		return *cached, "", ""
	}
	defer func() {
		_ = lock.Close()
		_ = os.Remove(resultPath + ".lock")
	}()

	dir, err := ensureReleaseDir(root, params.ProjectID, params.Environment, releaseID)
	if err != nil {
		return helperResponse{}, "NOT_ALLOWED", "invalid deployment directory"
	}

	compose := []byte(params.ComposeYAML)
	if actionIsRollbackCompose(params) {
		var readErr error
		compose, readErr = os.ReadFile(filepath.Join(dir, "compose.yaml"))
		if readErr != nil {
			return helperResponse{}, "DOCKER_ERROR", "target release has no stored Compose file"
		}
	}
	if len(compose) == 0 {
		return helperResponse{}, "NOT_ALLOWED", "composeYaml is required"
	}
	if err := validateCompose(compose, dir, volumePrefix(params)); err != nil {
		return helperResponse{}, "UNSAFE_COMPOSE", err.Error()
	}
	if params.ComposeSHA256 != "" {
		sum := sha256.Sum256(compose)
		if !strings.EqualFold(params.ComposeSHA256, hex.EncodeToString(sum[:])) {
			return helperResponse{}, "UNSAFE_COMPOSE", "composeSha256 does not match composeYaml"
		}
	}

	if actionIsRollbackCompose(params) {
		incomingEnv := params.Env
		if env, readErr := os.ReadFile(filepath.Join(dir, ".env")); readErr == nil {
			params.Env = parseEnvFile(string(env))
		}
		for key, value := range incomingEnv {
			params.Env[key] = value
		}
		addTunnelEnvironment(&params)
		if strategy, readErr := os.ReadFile(filepath.Join(dir, "strategy")); readErr == nil {
			params.Strategy = strings.TrimSpace(string(strategy))
		}
	} else {
		if err := os.MkdirAll(filepath.Join(filepath.Dir(dir), "data"), 0o700); err != nil {
			return helperResponse{}, "DOCKER_ERROR", "could not create deployment data directory"
		}
		dataLink := filepath.Join(dir, "data")
		if _, statErr := os.Lstat(dataLink); os.IsNotExist(statErr) {
			if err := os.Symlink(filepath.Join("..", "data"), dataLink); err != nil {
				return helperResponse{}, "DOCKER_ERROR", "could not link persistent data directory"
			}
		}
		compose, err = addTunnelSidecars(compose, &params)
		if err != nil {
			return helperResponse{}, "UNSAFE_COMPOSE", err.Error()
		}
		if err := validateCompose(compose, dir, volumePrefix(params)); err != nil {
			return helperResponse{}, "UNSAFE_COMPOSE", err.Error()
		}
		compose, err = addOwnershipLabels(compose, params)
		if err != nil {
			return helperResponse{}, "UNSAFE_COMPOSE", "could not label Compose services"
		}
		if err := writePrivateFile(filepath.Join(dir, "compose.yaml"), compose); err != nil {
			return helperResponse{}, "DOCKER_ERROR", "could not write Compose file"
		}
		envFile, err := encodeEnvFile(params.Env)
		if err != nil {
			return helperResponse{}, "NOT_ALLOWED", err.Error()
		}
		if err := writePrivateFile(filepath.Join(dir, ".env"), envFile); err != nil {
			return helperResponse{}, "DOCKER_ERROR", "could not write deployment environment"
		}
		if err := writePrivateFile(filepath.Join(dir, "strategy"), []byte(defaultStrategy(params.Strategy))); err != nil {
			return helperResponse{}, "DOCKER_ERROR", "could not write deployment metadata"
		}
	}

	if defaultStrategy(params.Strategy) == "blue-green" && composeHasPorts(compose) {
		// Two colours cannot hold the same host port at once; blue-green releases are reached
		// through the InfraBridge tunnel only.
		return helperResponse{}, "NOT_ALLOWED", "blue-green releases cannot publish host ports"
	}
	if err := checkHealthCheckParams(params.HealthCheck); err != nil {
		return helperResponse{}, "NOT_ALLOWED", err.Error()
	}

	projectName := composeProjectName(params, releaseID)
	prevID, prevDir, prevProject := activeRelease(root, params)
	output := &limitedBuffer{max: 1024 * 1024}

	// Image pulls get their own time budget so a large image cannot use up the health timeout.
	if _, code, message := runDocker(pullTimeout, "docker", composeArgs(projectName, dir, "pull", "--quiet")...); code != "" {
		if code == "TIMEOUT" {
			message = fmt.Sprintf("image pull exceeded %s", pullTimeout)
		}
		return helperResponse{}, code, redact(message, params.Env)
	}
	for _, migration := range params.Migrations {
		if !resourceNamePattern.MatchString(migration.Service) || len(migration.Command) == 0 {
			return helperResponse{}, "NOT_ALLOWED", "migration service and command are required"
		}
		for _, argument := range migration.Command {
			if argument == "" || strings.ContainsRune(argument, '\x00') {
				return helperResponse{}, "NOT_ALLOWED", "migration command contains an invalid argument"
			}
		}
		args := composeArgs(projectName, dir, "run", "--rm", migration.Service)
		args = append(args, migration.Command...)
		if _, code, message := runDocker(10*time.Minute, "docker", args...); code != "" {
			return helperResponse{}, "MIGRATION_FAILED", redact(message, params.Env)
		}
	}

	healthTimeout := validTimeout(params.HealthCheck.TimeoutSec)
	upOutput, code, message := runDocker(healthTimeout+time.Minute, "docker",
		composeArgs(projectName, dir, "up", "-d", "--remove-orphans", "--wait", "--wait-timeout", strconv.Itoa(int(healthTimeout.Seconds())))...)
	_, _ = output.Write([]byte(upOutput))
	if code == "" {
		code, message = httpHealthCheck(projectName, dir, params.HealthCheck, healthTimeout)
	} else if code == "TIMEOUT" || strings.Contains(strings.ToLower(message), "health") {
		code = "HEALTH_FAILED"
	}
	if code != "" {
		if message == "" {
			message = "docker compose failed"
		}
		message = redact(message, params.Env) + restoreAfterFailure(projectName, dir, prevID, prevDir, prevProject, releaseID)
		return helperResponse{}, code, message
	}

	// The new release is healthy. Stop the previous one if it ran as a different Compose
	// project (blue-green, or a change of strategy). Volumes are kept: `down` runs without -v.
	if prevProject != "" && prevProject != projectName {
		_, _, _ = runDocker(2*time.Minute, "docker", composeArgs(prevProject, prevDir, "down", "--remove-orphans")...)
	}

	if err := writePrivateFile(filepath.Join(root, params.ProjectID, params.Environment, ".active-release"), []byte(releaseID)); err != nil {
		return helperResponse{}, "DOCKER_ERROR", "deployment succeeded but active release could not be recorded"
	}
	response := helperResponse{
		OK:        true,
		ReleaseID: releaseID,
		Services:  []map[string]string{},
		Result:    map[string]interface{}{"output": redact(output.String(), params.Env)},
	}
	encoded, err := json.Marshal(response)
	if err != nil {
		return helperResponse{}, "DOCKER_ERROR", "deployment result could not be stored"
	}
	if err := atomicWriteFile(resultPath, encoded, 0o600); err != nil {
		return helperResponse{}, "DOCKER_ERROR", "deployment result could not be stored"
	}
	return response, "", ""
}

// tunnelLiteralPattern limits values written literally into the sidecar's Compose environment:
// no `$` (Compose would interpolate it), quotes, spaces or line breaks.
var tunnelLiteralPattern = regexp.MustCompile(`^[A-Za-z0-9._:/-]{1,200}$`)

// addTunnelSidecars adds one `ib-tunnel-<service>` container per public service. The sidecar
// (clients/tunnel-client) asks the Tunnel Controller for a session itself and renews it whenever
// the gateway rejects its grant, so a deployed route survives gateway restarts. Its only secret,
// the instance's tunnel client token, reaches it through the release's private .env file.
func addTunnelSidecars(compose []byte, params *operationParams) ([]byte, error) {
	if len(params.Tunnels) == 0 {
		return compose, nil
	}
	var document map[string]interface{}
	if err := yaml.Unmarshal(compose, &document); err != nil {
		return nil, err
	}
	services, ok := document["services"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("services must be a map")
	}
	for index, tunnel := range params.Tunnels {
		if !resourceNamePattern.MatchString(tunnel.Service) || services[tunnel.Service] == nil {
			return nil, fmt.Errorf("tunnel service %q is not in Compose", tunnel.Service)
		}
		if tunnel.Port < 1 || tunnel.Port > 65535 {
			return nil, fmt.Errorf("tunnel port is invalid")
		}
		if !hasImageDigest(tunnel.Image) || tunnel.Token == "" {
			return nil, fmt.Errorf("tunnel image and credentials are required")
		}
		if !strings.HasPrefix(tunnel.APIURL, "https://") {
			return nil, fmt.Errorf("tunnel API URL must use https")
		}
		for _, literal := range []string{tunnel.APIURL, tunnel.ClientID, tunnel.ServiceID, tunnel.Mode} {
			if !tunnelLiteralPattern.MatchString(literal) {
				return nil, fmt.Errorf("tunnel parameters contain invalid characters")
			}
		}
		sidecarName := "ib-tunnel-" + tunnel.Service
		if services[sidecarName] != nil {
			return nil, fmt.Errorf("service name %q is reserved", sidecarName)
		}
		services[sidecarName] = map[string]interface{}{
			"image":      tunnel.Image,
			"restart":    "unless-stopped",
			"depends_on": []interface{}{tunnel.Service},
			// Bounded logs (frpc reconnects can be chatty); Docker keeps json-file logs forever.
			"logging": map[string]interface{}{
				"driver":  "json-file",
				"options": map[string]interface{}{"max-size": "10m", "max-file": "3"},
			},
			"environment": map[string]interface{}{
				"IB_TUNNEL_API":        tunnel.APIURL,
				"IB_TUNNEL_TOKEN":      "${" + tunnelTokenVariable(index) + "}",
				"IB_TUNNEL_CLIENT_ID":  tunnel.ClientID,
				"IB_TUNNEL_SERVICE_ID": tunnel.ServiceID,
				"IB_TUNNEL_LOCAL_HOST": tunnel.Service,
				"IB_TUNNEL_LOCAL_PORT": strconv.Itoa(tunnel.Port),
				"IB_TUNNEL_MODE":       tunnel.Mode,
			},
		}
	}
	document["services"] = services
	addTunnelEnvironment(params)
	return yaml.Marshal(document)
}

func tunnelTokenVariable(index int) string {
	return fmt.Sprintf("IB_TUNNEL_%d_TOKEN", index)
}

func addTunnelEnvironment(params *operationParams) {
	if params.Env == nil {
		params.Env = map[string]string{}
	}
	for index, tunnel := range params.Tunnels {
		params.Env[tunnelTokenVariable(index)] = tunnel.Token
	}
}

const pullTimeout = 15 * time.Minute

var (
	healthPathPattern  = regexp.MustCompile(`^/[A-Za-z0-9._~/%-]*$`)
	containerIDPattern = regexp.MustCompile(`^[a-f0-9]{12,64}$`)
)

func composeArgs(project, dir string, extra ...string) []string {
	args := []string{"compose", "-p", project, "-f", filepath.Join(dir, "compose.yaml"), "--env-file", filepath.Join(dir, ".env")}
	return append(args, extra...)
}

func volumePrefix(params operationParams) string {
	return "ib-" + params.ProjectID + "-" + params.Environment + "-"
}

// activeRelease returns the release that is serving now, its directory and Compose project.
func activeRelease(root string, params operationParams) (string, string, string) {
	envDir, err := ensureDirectories(root, params.ProjectID, params.Environment)
	if err != nil {
		return "", "", ""
	}
	raw, err := os.ReadFile(filepath.Join(envDir, ".active-release"))
	if err != nil {
		return "", "", ""
	}
	id := strings.ToLower(strings.TrimSpace(string(raw)))
	if !releaseIDPattern.MatchString(id) {
		return "", "", ""
	}
	dir, err := ensureReleaseDir(root, params.ProjectID, params.Environment, id)
	if err != nil {
		return "", "", ""
	}
	return id, dir, storedProjectName(params, dir, id)
}

func storedProjectName(params operationParams, dir, releaseID string) string {
	strategy, _ := os.ReadFile(filepath.Join(dir, "strategy"))
	stored := params
	stored.Strategy = strings.TrimSpace(string(strategy))
	return composeProjectName(stored, releaseID)
}

func checkHealthCheckParams(hc healthCheckParams) error {
	if hc.Service == "" && hc.Path == "" && hc.Port == 0 {
		return nil
	}
	if !resourceNamePattern.MatchString(hc.Service) {
		return fmt.Errorf("healthCheck.service is invalid")
	}
	if !healthPathPattern.MatchString(hc.Path) || len(hc.Path) > 256 {
		return fmt.Errorf("healthCheck.path is invalid")
	}
	if hc.Port < 1 || hc.Port > 65535 {
		return fmt.Errorf("healthCheck.port is invalid")
	}
	return nil
}

// httpHealthCheck calls GET http://<container-ip>:<port><path> until it answers 2xx/3xx.
// `up --wait` only covers health checks the Compose file declares itself.
func httpHealthCheck(project, dir string, hc healthCheckParams, timeout time.Duration) (string, string) {
	if hc.Service == "" {
		return "", ""
	}
	ids, code, message := runDocker(30*time.Second, "docker", composeArgs(project, dir, "ps", "-q", hc.Service)...)
	if code != "" {
		return code, message
	}
	id := strings.TrimSpace(strings.SplitN(strings.TrimSpace(ids), "\n", 2)[0])
	if !containerIDPattern.MatchString(id) {
		return "HEALTH_FAILED", fmt.Sprintf("service %s has no running container", hc.Service)
	}
	ips, code, message := runDocker(30*time.Second, "docker", "inspect", "-f",
		"{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", id)
	if code != "" {
		return code, message
	}
	fields := strings.Fields(ips)
	if len(fields) == 0 || net.ParseIP(fields[0]) == nil {
		return "HEALTH_FAILED", fmt.Sprintf("service %s has no container address", hc.Service)
	}
	url := "http://" + net.JoinHostPort(fields[0], strconv.Itoa(hc.Port)) + hc.Path
	client := &http.Client{
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	last := "no response"
	for deadline := time.Now().Add(timeout); time.Now().Before(deadline); time.Sleep(2 * time.Second) {
		resp, err := client.Get(url)
		if err != nil {
			last = "unreachable"
			continue
		}
		_ = resp.Body.Close()
		if resp.StatusCode >= 200 && resp.StatusCode < 400 {
			return "", ""
		}
		last = fmt.Sprintf("status %d", resp.StatusCode)
	}
	return "HEALTH_FAILED", fmt.Sprintf("health check %s on service %s failed (%s)", hc.Path, hc.Service, last)
}

// restoreAfterFailure keeps the previous release serving when a new release fails.
func restoreAfterFailure(project, dir, prevID, prevDir, prevProject, releaseID string) string {
	if prevID == "" || prevID == releaseID {
		return ""
	}
	if prevProject == project {
		// Same Compose project: the failed release replaced the old containers. Bring the old ones back.
		if _, code, _ := runDocker(5*time.Minute, "docker", composeArgs(prevProject, prevDir, "up", "-d", "--remove-orphans")...); code != "" {
			return "; the previous release could not be restored"
		}
		return "; the previous release was restored"
	}
	// Different project: the previous release is still running. Remove the failed one.
	_, _, _ = runDocker(2*time.Minute, "docker", composeArgs(project, dir, "down", "--remove-orphans")...)
	return "; the previous release kept serving"
}

func actionIsRollbackCompose(params operationParams) bool {
	return params.TargetReleaseID != ""
}

func deploymentStatus(root string, params operationParams) (helperResponse, string, string) {
	envDir, err := ensureDirectories(root, params.ProjectID, params.Environment)
	if err != nil {
		return helperResponse{}, "NOT_ALLOWED", "invalid deployment directory"
	}
	releaseIDBytes, err := os.ReadFile(filepath.Join(envDir, ".active-release"))
	if err != nil {
		return helperResponse{OK: true, Result: map[string]interface{}{"activeReleaseId": ""}}, "", ""
	}
	releaseID := strings.TrimSpace(string(releaseIDBytes))
	if !releaseIDPattern.MatchString(releaseID) {
		return helperResponse{}, "DOCKER_ERROR", "stored active release is invalid"
	}
	dir, err := ensureReleaseDir(root, params.ProjectID, params.Environment, strings.ToLower(releaseID))
	if err != nil {
		return helperResponse{}, "NOT_ALLOWED", "invalid active release directory"
	}
	projectName := "ib-" + params.ProjectID + "-" + params.Environment
	var strategy []byte
	if strategy, err = os.ReadFile(filepath.Join(dir, "strategy")); err == nil && strings.TrimSpace(string(strategy)) == "blue-green" {
		projectName = composeProjectName(params, strings.ToLower(releaseID))
	}
	output, code, message := runDocker(30*time.Second, "docker", "compose", "-p", projectName,
		"-f", filepath.Join(dir, "compose.yaml"), "ps", "--format", "json")
	if code != "" {
		return helperResponse{}, code, message
	}
	return helperResponse{OK: true, ReleaseID: strings.ToLower(releaseID), Result: map[string]interface{}{"activeReleaseId": strings.ToLower(releaseID), "services": output}}, "", ""
}

func deploymentLogs(root string, params operationParams) (helperResponse, string, string) {
	tail := params.TailLines
	if tail < 1 {
		tail = 100
	}
	if tail > 2000 {
		return helperResponse{}, "NOT_ALLOWED", "tailLines must not exceed 2000"
	}
	envDir, err := ensureDirectories(root, params.ProjectID, params.Environment)
	if err != nil {
		return helperResponse{}, "NOT_ALLOWED", "invalid deployment directory"
	}
	releaseIDBytes, err := os.ReadFile(filepath.Join(envDir, ".active-release"))
	if err != nil {
		return helperResponse{}, "DOCKER_ERROR", "no active release"
	}
	releaseID := strings.TrimSpace(string(releaseIDBytes))
	if !releaseIDPattern.MatchString(releaseID) {
		return helperResponse{}, "DOCKER_ERROR", "stored active release is invalid"
	}
	dir, err := ensureReleaseDir(root, params.ProjectID, params.Environment, strings.ToLower(releaseID))
	if err != nil {
		return helperResponse{}, "NOT_ALLOWED", "invalid active release directory"
	}
	projectName := "ib-" + params.ProjectID + "-" + params.Environment
	if strategy, readErr := os.ReadFile(filepath.Join(dir, "strategy")); readErr == nil && strings.TrimSpace(string(strategy)) == "blue-green" {
		projectName = composeProjectName(params, strings.ToLower(releaseID))
	}
	args := []string{"compose", "-p", projectName, "-f", filepath.Join(dir, "compose.yaml"), "--env-file", filepath.Join(dir, ".env"), "logs", "--no-color", "--tail", fmt.Sprint(tail)}
	if params.Service != "" {
		if !regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`).MatchString(params.Service) {
			return helperResponse{}, "NOT_ALLOWED", "invalid service name"
		}
		args = append(args, params.Service)
	}
	output, code, message := runDocker(30*time.Second, "docker", args...)
	if code != "" {
		return helperResponse{}, code, message
	}
	envBytes, _ := os.ReadFile(filepath.Join(dir, ".env"))
	values := parseEnvFile(string(envBytes))
	lines := strings.Split(strings.TrimRight(output, "\n"), "\n")
	for i := range lines {
		lines[i] = redact(lines[i], values)
	}
	return helperResponse{OK: true, ReleaseID: strings.ToLower(releaseID), Lines: lines}, "", ""
}

func runDocker(timeout time.Duration, name string, args ...string) (string, string, string) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out := &limitedBuffer{max: 1024 * 1024}
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout = out
	cmd.Stderr = out
	if err := cmd.Run(); err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return "", "TIMEOUT", "docker operation timed out"
		}
		if output := strings.TrimSpace(out.String()); output != "" {
			return "", "DOCKER_ERROR", output
		}
		return "", "DOCKER_ERROR", "docker operation failed"
	}
	return out.String(), "", ""
}

func addOwnershipLabels(compose []byte, params operationParams) ([]byte, error) {
	var document map[string]interface{}
	if err := yaml.Unmarshal(compose, &document); err != nil {
		return nil, err
	}
	services, ok := document["services"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("services must be a map")
	}
	for name, raw := range services {
		service, ok := raw.(map[string]interface{})
		if !ok {
			return nil, fmt.Errorf("service %q must be a map", name)
		}
		labels, ok := service["labels"].(map[string]interface{})
		if !ok {
			labels = map[string]interface{}{}
			if values, valuesOK := service["labels"].([]interface{}); valuesOK {
				for _, item := range values {
					text, ok := item.(string)
					if !ok {
						continue
					}
					pair := strings.SplitN(text, "=", 2)
					if len(pair) == 2 {
						labels[pair[0]] = pair[1]
					}
				}
			}
		}
		labels["infrabridge.project"] = params.ProjectID
		labels["infrabridge.env"] = params.Environment
		labels["infrabridge.release"] = strings.ToLower(params.ReleaseID)
		service["labels"] = labels
		services[name] = service
	}
	document["services"] = services
	// Name every top-level volume after the project and environment, so blue-green colours and
	// later releases (each its own Compose project) keep using the same data.
	if volumes, ok := document["volumes"].(map[string]interface{}); ok {
		for name, raw := range volumes {
			volume, _ := raw.(map[string]interface{})
			if volume == nil {
				volume = map[string]interface{}{}
			}
			volume["name"] = volumePrefix(params) + name
			volumes[name] = volume
		}
		document["volumes"] = volumes
	}
	return yaml.Marshal(document)
}

func validateEnv(values map[string]string) error {
	for key, value := range values {
		if !regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`).MatchString(key) {
			return fmt.Errorf("invalid environment variable name")
		}
		if strings.ContainsAny(value, "\x00\r\n") {
			return fmt.Errorf("environment variable values cannot contain NUL or line breaks")
		}
	}
	return nil
}

func encodeEnvFile(values map[string]string) ([]byte, error) {
	if err := validateEnv(values); err != nil {
		return nil, err
	}
	var builder strings.Builder
	for key, value := range values {
		escaped := strings.ReplaceAll(value, `\`, `\\`)
		escaped = strings.ReplaceAll(escaped, `'`, `\'`)
		fmt.Fprintf(&builder, "%s='%s'\n", key, escaped)
	}
	return []byte(builder.String()), nil
}

func parseEnvFile(value string) map[string]string {
	result := map[string]string{}
	for _, line := range strings.Split(value, "\n") {
		key, value, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		value = strings.Trim(value, "'")
		value = strings.ReplaceAll(value, `\'`, `'`)
		value = strings.ReplaceAll(value, `\\`, `\`)
		result[key] = value
	}
	return result
}

func redact(value string, secrets map[string]string) string {
	for _, secret := range secrets {
		if secret != "" {
			value = strings.ReplaceAll(value, secret, "[REDACTED]")
		}
	}
	return value
}

func writePrivateFile(path string, value []byte) error {
	return atomicWriteFile(path, value, 0o600)
}

func atomicWriteFile(path string, value []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".infrabridge-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(value); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	return nil
}

func defaultStrategy(value string) string {
	if value == "" {
		return "recreate"
	}
	return value
}

func composeProjectName(params operationParams, releaseID string) string {
	if params.Strategy == "blue-green" {
		return "ib-" + params.ProjectID + "-" + params.Environment + "-" + strings.ToLower(releaseID[:8])
	}
	return "ib-" + params.ProjectID + "-" + params.Environment
}

func acquireIdempotency(resultPath string) (*os.File, *helperResponse, string, string) {
	lockPath := resultPath + ".lock"
	for attempt := 0; attempt < 100; attempt++ {
		if result, readErr := os.ReadFile(resultPath); readErr == nil {
			var cached helperResponse
			if json.Unmarshal(result, &cached) == nil {
				return nil, &cached, "", ""
			}
		}
		lock, err := os.OpenFile(lockPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			return lock, nil, "", ""
		}
		if !os.IsExist(err) {
			return nil, nil, "DOCKER_ERROR", "could not acquire deployment idempotency lock"
		}
		if info, statErr := os.Stat(lockPath); statErr == nil && time.Since(info.ModTime()) > 15*time.Minute {
			_ = os.Remove(lockPath)
			continue
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil, nil, "TIMEOUT", "timed out waiting for an identical deployment operation"
}
