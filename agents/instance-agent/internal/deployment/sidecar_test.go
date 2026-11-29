package deployment

import (
	"strings"
	"testing"
)

func TestTunnelSidecarPassesComposeValidation(t *testing.T) {
	compose := []byte("services:\n  web:\n    image: registry.example/web@sha256:" + strings.Repeat("a", 64) + "\n")
	params := operationParams{
		Env: map[string]string{"APP": "1"},
		Tunnels: []tunnelParams{{
			Service:   "web",
			Port:      80,
			ServiceID: "6de95230-8a8b-4a0f-b418-b8eb0ef2ff25",
			ClientID:  "d3c8a4a4-9c1c-42db-9740-b7f719a82c09",
			APIURL:    "https://control.example.test",
			Token:     "secret-token",
			Mode:      "persistent",
			Image:     "registry.example/tunnel@sha256:" + strings.Repeat("b", 64),
		}},
	}
	out, err := addTunnelSidecars(compose, &params)
	if err != nil {
		t.Fatalf("addTunnelSidecars: %v", err)
	}
	if err := validateCompose(out, t.TempDir(), "ib-p-production-"); err != nil {
		t.Fatalf("sidecar Compose rejected: %v\n%s", err, out)
	}
	text := string(out)
	if strings.Contains(text, "secret-token") {
		t.Fatalf("token written into Compose:\n%s", text)
	}
	if !strings.Contains(text, "${IB_TUNNEL_0_TOKEN}") || params.Env["IB_TUNNEL_0_TOKEN"] != "secret-token" {
		t.Fatalf("token not passed through the private .env")
	}
}

func TestTunnelSidecarRejectsUnsafeValues(t *testing.T) {
	compose := []byte("services:\n  web:\n    image: registry.example/web@sha256:" + strings.Repeat("a", 64) + "\n")
	base := tunnelParams{
		Service: "web", Port: 80, ServiceID: "s", ClientID: "c", APIURL: "https://control.example.test",
		Token: "t", Mode: "persistent", Image: "registry.example/tunnel@sha256:" + strings.Repeat("b", 64),
	}
	cases := map[string]func(*tunnelParams){
		"interpolation in API URL": func(p *tunnelParams) { p.APIURL = "https://x/${HOME}" },
		"plain http":               func(p *tunnelParams) { p.APIURL = "http://control.example.test" },
		"unknown service":          func(p *tunnelParams) { p.Service = "other" },
		"image without digest":     func(p *tunnelParams) { p.Image = "registry.example/tunnel:latest" },
	}
	for name, mutate := range cases {
		tunnel := base
		mutate(&tunnel)
		params := operationParams{Tunnels: []tunnelParams{tunnel}}
		if _, err := addTunnelSidecars(compose, &params); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}
