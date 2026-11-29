package deployment

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type composeSafetyVector struct {
	Name    string `json:"name"`
	Valid   bool   `json:"valid"`
	Compose string `json:"compose"`
}

func TestRunHelperUsesSharedComposeSafetyVectors(t *testing.T) {
	vectorPath := filepath.Join("..", "..", "..", "..", "packages", "instance-contracts", "test-vectors", "compose-safety.json")
	raw, err := os.ReadFile(vectorPath)
	if err != nil {
		t.Fatal(err)
	}
	var vectors []composeSafetyVector
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors) == 0 {
		t.Fatal("expected shared Compose safety vectors")
	}

	for _, vector := range vectors {
		t.Run(vector.Name, func(t *testing.T) {
			root := t.TempDir()
			setupFakeDocker(t, root)
			request := helperRequest{
				Action: "deploy_compose",
				Path:   "/ignored/request/path",
				Params: map[string]interface{}{
					"projectId":      "ib-synth",
					"environment":    "test",
					"releaseId":      "123e4567-e89b-12d3-a456-426614174000",
					"idempotencyKey": "vector-" + vector.Name,
					"composeYaml":    vector.Compose,
					"env":            map[string]string{},
				},
			}
			input, err := json.Marshal(request)
			if err != nil {
				t.Fatal(err)
			}
			var output bytes.Buffer
			if err := RunHelper(bytes.NewReader(input), &output, filepath.Join(root, "deployments")); err != nil {
				t.Fatal(err)
			}
			var response helperResponse
			if err := json.Unmarshal(output.Bytes(), &response); err != nil {
				t.Fatalf("invalid helper response: %s (%v)", output.String(), err)
			}
			if response.OK != vector.Valid {
				t.Fatalf("expected ok=%t, got %+v", vector.Valid, response)
			}
			if !vector.Valid && response.Code != "UNSAFE_COMPOSE" {
				t.Fatalf("expected UNSAFE_COMPOSE, got %+v", response)
			}
		})
	}
}

func TestRunHelperRejectsTraversalAndUnknownActions(t *testing.T) {
	base := helperRequest{
		Action: "deployment_status",
		Params: map[string]interface{}{"projectId": "project", "environment": "prod"},
	}
	cases := []struct {
		name   string
		action string
		field  string
		value  string
	}{
		{name: "unknown action", action: "shell"},
		{name: "project traversal", action: "deployment_status", field: "projectId", value: "../escape"},
		{name: "environment traversal", action: "deployment_status", field: "environment", value: "../escape"},
		{name: "release traversal", action: "deploy_compose", field: "releaseId", value: "../escape"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			request := base
			request.Action = tc.action
			params := map[string]interface{}{"projectId": "project", "environment": "prod"}
			if tc.field != "" {
				params[tc.field] = tc.value
			}
			if tc.action == "deploy_compose" {
				params["idempotencyKey"] = "invalid-release"
			}
			request.Params = params
			input, err := json.Marshal(request)
			if err != nil {
				t.Fatal(err)
			}
			var output bytes.Buffer
			if err := RunHelper(bytes.NewReader(input), &output, filepath.Join(t.TempDir(), "deployments")); err != nil {
				t.Fatal(err)
			}
			var response helperResponse
			if err := json.Unmarshal(output.Bytes(), &response); err != nil {
				t.Fatal(err)
			}
			if response.OK || response.Code != "NOT_ALLOWED" {
				t.Fatalf("expected NOT_ALLOWED, got %+v", response)
			}
		})
	}
}

func TestRunHelperReturnsStoredResultForRepeatedIdempotencyKey(t *testing.T) {
	root := t.TempDir()
	marker := filepath.Join(root, "docker-calls")
	setupFakeDockerWithMarker(t, root, marker)
	request := helperRequest{
		Action: "deploy_compose",
		Params: map[string]interface{}{
			"projectId":      "ib-synth",
			"environment":    "production",
			"releaseId":      "123e4567-e89b-12d3-a456-426614174000",
			"idempotencyKey": "deployment:deploying:1",
			"composeYaml":    "services:\n  web:\n    image: registry.example/web@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
			"env":            map[string]string{"API_KEY": "secret-value"},
		},
	}
	input, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		var output bytes.Buffer
		if err := RunHelper(bytes.NewReader(input), &output, filepath.Join(root, "deployments")); err != nil {
			t.Fatal(err)
		}
		var response helperResponse
		if err := json.Unmarshal(output.Bytes(), &response); err != nil || !response.OK {
			t.Fatalf("expected successful deployment response, got %s (%v)", output.String(), err)
		}
	}
	calls, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	// One deployment runs docker twice (`compose pull`, then `compose up`); the repeated request
	// with the same idempotency key must not run it again.
	if got := strings.Count(string(calls), "called"); got != 2 {
		t.Fatalf("expected one deployment (2 docker calls) for the idempotency key, got %d calls", got)
	}
}

func setupFakeDocker(t *testing.T, dir string) {
	t.Helper()
	setupFakeDockerWithMarker(t, dir, "")
}

func setupFakeDockerWithMarker(t *testing.T, dir, marker string) {
	t.Helper()
	binDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\n"
	if marker != "" {
		script += "printf 'called\\n' >> \"$DOCKER_MARKER\"\n"
		t.Setenv("DOCKER_MARKER", marker)
	}
	script += "printf '{\"Containers\":[]}\\n'\n"
	if err := os.WriteFile(filepath.Join(binDir, "docker"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)
}
