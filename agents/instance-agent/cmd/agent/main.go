package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/sampathachalla/DevBridge/agents/instance-agent/internal/collector"
	"github.com/sampathachalla/DevBridge/agents/instance-agent/internal/deployment"
)

type AgentConfig struct {
	ControllerURL             string   `json:"controllerUrl"`
	InstanceID                string   `json:"instanceId"`
	AgentID                   string   `json:"agentId"`
	AgentToken                string   `json:"agentToken"`
	DeploymentEnabled         bool     `json:"deploymentEnabled,omitempty"`
	AllowedDeploymentProjects []string `json:"allowedDeploymentProjects,omitempty"`
}

type Envelope struct {
	ProtocolVersion string                 `json:"protocolVersion"`
	Type            string                 `json:"type"`
	CorrelationID   string                 `json:"correlationId,omitempty"`
	Timestamp       string                 `json:"timestamp"`
	Payload         map[string]interface{} `json:"payload"`
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "deploy-helper" {
		if err := deployment.RunHelper(os.Stdin, os.Stdout, "/var/lib/infrabridge/deployments"); err != nil {
			log.Fatalf("Deployment helper failed: %v", err)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "enroll" {
		runEnroll(os.Args[2:])
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "version" {
		fmt.Println(collector.AgentVersion)
		return
	}

	cfgPath := flag.String("config", "/etc/infrabridge/agent.json", "Path to agent config")
	flag.Parse()

	cfg, err := loadAgentConfig(*cfgPath)
	if err != nil {
		log.Fatalf("Failed to load agent config %s: %v", *cfgPath, err)
	}

	stopCh := make(chan os.Signal, 1)
	signal.Notify(stopCh, syscall.SIGINT, syscall.SIGTERM)

	cpuTracker := &collector.CPUTracker{}
	// Prime CPU baseline
	_ = cpuTracker.SamplePercent()

	backoff := 2 * time.Second
	for {
		select {
		case <-stopCh:
			log.Println("Shutting down InfraBridge instance-agent")
			return
		default:
		}

		err := runSession(cfg, cpuTracker, stopCh)
		if err == nil {
			return
		}
		log.Printf("Session ended: %v; reconnecting in %s", err, backoff)
		jitter := time.Duration(rand.Int63n(int64(backoff / 2)))
		select {
		case <-stopCh:
			return
		case <-time.After(backoff + jitter):
		}
		backoff *= 2
		if backoff > 60*time.Second {
			backoff = 60 * time.Second
		}
	}
}

func runEnroll(args []string) {
	fs := flag.NewFlagSet("enroll", flag.ExitOnError)
	controller := fs.String("controller", "", "Controller URL")
	cfgPath := fs.String("config", "/etc/infrabridge/agent.json", "Output config path")
	provider := fs.String("provider", "linux", "Cloud provider (gcp, oci, aws, linux)")
	role := fs.String("role", "application", "Instance role")
	displayName := fs.String("name", "", "Display name")
	tokenFile := fs.String("token-file", "", "File containing enrollment token (or - for stdin)")
	_ = fs.Parse(args)

	if *controller == "" || *tokenFile == "" {
		log.Fatal("--controller and --token-file are required")
	}

	var tokBytes []byte
	var err error
	if *tokenFile == "-" {
		tokBytes, err = io.ReadAll(os.Stdin)
	} else {
		tokBytes, err = os.ReadFile(*tokenFile)
	}
	if err != nil {
		log.Fatalf("Failed to read enrollment token: %v", err)
	}
	token := strings.TrimSpace(string(tokBytes))

	sys := collector.CollectSystemInfo()
	if *displayName == "" {
		*displayName = sys.Hostname
	}

	body, _ := json.Marshal(map[string]interface{}{
		"enrollmentToken": token,
		"hostname":        sys.Hostname,
		"displayName":     *displayName,
		"provider":        *provider,
		"role":            *role,
		"publicIps":       sys.PublicIps,
		"privateIps":      sys.PrivateIps,
		"osName":          sys.OSName,
		"osVersion":       sys.OSVersion,
		"arch":            sys.Arch,
		"agentVersion":    collector.AgentVersion,
	})

	url := strings.TrimRight(*controller, "/") + "/api/v1/agent/enroll"
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Post(url, "application/json", bytes.NewReader(body))
	if err != nil {
		log.Fatalf("Enrollment request failed: %v", err)
	}
	defer resp.Body.Close()

	respBytes, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 201 {
		log.Fatalf("Enrollment rejected (%d): %s", resp.StatusCode, string(respBytes))
	}

	var out struct {
		InstanceID string `json:"instanceId"`
		AgentID    string `json:"agentId"`
		AgentToken string `json:"agentToken"`
	}
	if err := json.Unmarshal(respBytes, &out); err != nil {
		log.Fatalf("Invalid enrollment response: %v", err)
	}

	if err := os.MkdirAll(filepath.Dir(*cfgPath), 0o700); err != nil {
		log.Fatalf("Failed to create config dir: %v", err)
	}
	cfgBytes, _ := json.MarshalIndent(AgentConfig{
		ControllerURL: strings.TrimRight(*controller, "/"),
		InstanceID:    out.InstanceID,
		AgentID:       out.AgentID,
		AgentToken:    out.AgentToken,
	}, "", "  ")
	if err := os.WriteFile(*cfgPath, cfgBytes, 0o600); err != nil {
		log.Fatalf("Failed to write config: %v", err)
	}
	fmt.Printf("Enrolled instance %s (agent %s)\n", out.InstanceID, out.AgentID)
}

func runSession(cfg AgentConfig, cpuTracker *collector.CPUTracker, stopCh <-chan os.Signal) error {
	wsURL := strings.Replace(cfg.ControllerURL, "https://", "wss://", 1)
	wsURL = strings.Replace(wsURL, "http://", "ws://", 1) + "/api/v1/agent/ws"

	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+cfg.AgentToken)
	headers.Set("x-agent-id", cfg.AgentID)

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		return err
	}
	defer conn.Close()
	log.Printf("Connected to %s as instance %s", wsURL, cfg.InstanceID)

	var writeMu sync.Mutex
	send := func(env Envelope) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return conn.WriteJSON(env)
	}

	// Send initial inventory + metrics immediately
	if err := sendInventory(send); err != nil {
		return err
	}
	if err := sendMetrics(send, cpuTracker); err != nil {
		return err
	}

	errCh := make(chan error, 1)
	go func() {
		for {
			var msg Envelope
			if err := conn.ReadJSON(&msg); err != nil {
				errCh <- err
				return
			}
			if msg.Type == "operation_request" {
				go handleOperation(cfg, msg, cpuTracker, send)
			}
		}
	}()

	hbTick := time.NewTicker(15 * time.Second)
	metTick := time.NewTicker(30 * time.Second)
	invTick := time.NewTicker(60 * time.Second)
	defer hbTick.Stop()
	defer metTick.Stop()
	defer invTick.Stop()

	for {
		select {
		case <-stopCh:
			_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "shutdown"))
			return nil
		case err := <-errCh:
			return err
		case <-hbTick.C:
			if err := send(Envelope{
				ProtocolVersion: "1.0",
				Type:            "heartbeat",
				Timestamp:       time.Now().UTC().Format(time.RFC3339),
				Payload:         map[string]interface{}{"ok": true},
			}); err != nil {
				return err
			}
		case <-metTick.C:
			if err := sendMetrics(send, cpuTracker); err != nil {
				return err
			}
		case <-invTick.C:
			if err := sendInventory(send); err != nil {
				return err
			}
		}
	}
}

func sendMetrics(send func(Envelope) error, cpu *collector.CPUTracker) error {
	m := collector.CollectMetrics(cpu)
	b, _ := json.Marshal(m)
	var payload map[string]interface{}
	_ = json.Unmarshal(b, &payload)
	return send(Envelope{
		ProtocolVersion: "1.0",
		Type:            "metrics",
		Timestamp:       time.Now().UTC().Format(time.RFC3339),
		Payload:         payload,
	})
}

func sendInventory(send func(Envelope) error) error {
	sys := collector.CollectSystemInfo()
	containers := collector.CollectContainers()
	services := collector.CollectServices()
	return send(Envelope{
		ProtocolVersion: "1.0",
		Type:            "inventory",
		Timestamp:       time.Now().UTC().Format(time.RFC3339),
		Payload: map[string]interface{}{
			"system":     sys,
			"containers": containers,
			"services":   services,
		},
	})
}

func handleOperation(cfg AgentConfig, msg Envelope, cpu *collector.CPUTracker, send func(Envelope) error) {
	opType, _ := msg.Payload["operationType"].(string)
	params, _ := msg.Payload["params"].(map[string]interface{})
	res := map[string]interface{}{"ok": true}

	switch opType {
	case "refresh_inventory":
		_ = sendInventory(send)
	case "refresh_metrics":
		_ = sendMetrics(send, cpu)
	case "get_container_logs":
		cid, _ := params["containerId"].(string)
		tail := 100
		if t, ok := params["tail"].(float64); ok {
			tail = int(t)
		}
		logs, err := collector.FetchContainerLogs(cid, tail)
		if err != nil {
			res = map[string]interface{}{"ok": false, "error": err.Error()}
		} else {
			res = map[string]interface{}{"ok": true, "logs": logs}
		}
	case "get_service_logs":
		svc, _ := params["serviceName"].(string)
		tail := 100
		if t, ok := params["tail"].(float64); ok {
			tail = int(t)
		}
		logs, err := collector.FetchServiceLogs(svc, tail)
		if err != nil {
			res = map[string]interface{}{"ok": false, "error": err.Error()}
		} else {
			res = map[string]interface{}{"ok": true, "logs": logs}
		}
	case "deploy_compose", "deployment_status", "deployment_logs", "rollback_deployment":
		if !cfg.DeploymentEnabled {
			res = map[string]interface{}{"ok": false, "error": "deployment operations are disabled on this instance"}
			break
		}
		projectID, _ := params["projectId"].(string)
		if !stringAllowed(projectID, cfg.AllowedDeploymentProjects) {
			res = map[string]interface{}{"ok": false, "error": "project is not authorized for deployment on this instance"}
			break
		}
		requestBytes, err := json.Marshal(map[string]interface{}{
			"action":      opType,
			"operationId": msg.CorrelationID,
			"params":      params,
		})
		if err != nil {
			res = map[string]interface{}{"ok": false, "error": "invalid deployment request"}
			break
		}
		timeout := 30 * time.Second
		if opType == "deploy_compose" || opType == "rollback_deployment" {
			// The helper's own budget: 15-minute pull, up to 10 minutes of health wait plus the
			// HTTP check, then restoring the previous release. Instance-manager waits 46 minutes.
			timeout = 45 * time.Minute
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, "sudo", "-n", "/usr/local/bin/infrabridge-agent", "deploy-helper")
		cmd.Stdin = bytes.NewReader(requestBytes)
		output := &limitedOutput{max: 1024 * 1024}
		cmd.Stdout = output
		cmd.Stderr = io.Discard
		runErr := cmd.Run()
		if ctx.Err() == context.DeadlineExceeded {
			res = map[string]interface{}{"ok": false, "code": "TIMEOUT", "message": "deployment helper operation timed out"}
			break
		}
		if output.overflow || json.Unmarshal(output.Bytes(), &res) != nil {
			res = map[string]interface{}{"ok": false, "code": "DOCKER_ERROR", "message": "invalid or oversized deployment helper response"}
			break
		}
		if runErr != nil {
			if ok, _ := res["ok"].(bool); !ok {
				break
			}
			res = map[string]interface{}{"ok": false, "code": "DOCKER_ERROR", "message": "deployment helper could not be executed"}
		}
	default:
		res = map[string]interface{}{"ok": false, "error": "unsupported operation"}
	}

	_ = send(Envelope{
		ProtocolVersion: "1.0",
		Type:            "operation_response",
		CorrelationID:   msg.CorrelationID,
		Timestamp:       time.Now().UTC().Format(time.RFC3339),
		Payload:         res,
	})
}

type limitedOutput struct {
	mu       sync.Mutex
	buffer   bytes.Buffer
	max      int
	overflow bool
}

func (w *limitedOutput) Write(value []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	remaining := w.max - w.buffer.Len()
	if remaining <= 0 {
		w.overflow = true
		return len(value), nil
	}
	if len(value) > remaining {
		w.overflow = true
		_, _ = w.buffer.Write(value[:remaining])
		return len(value), nil
	}
	return w.buffer.Write(value)
}

func (w *limitedOutput) Bytes() []byte {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]byte(nil), w.buffer.Bytes()...)
}

func stringAllowed(value string, allowed []string) bool {
	for _, candidate := range allowed {
		if value == candidate {
			return true
		}
	}
	return false
}

func loadAgentConfig(path string) (AgentConfig, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return AgentConfig{}, err
	}
	var cfg AgentConfig
	err = json.Unmarshal(b, &cfg)
	return cfg, err
}
