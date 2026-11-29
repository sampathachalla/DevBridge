package deployment

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// The rules here must match services/deployment-controller/src/deployments/planner.ts.
// packages/instance-contracts/test-vectors/compose-safety.json is the shared test set for both.

type composeDocument struct {
	Include  interface{}                       `yaml:"include"`
	Configs  interface{}                       `yaml:"configs"`
	Secrets  interface{}                       `yaml:"secrets"`
	Networks map[string]map[string]interface{} `yaml:"networks"`
	Volumes  map[string]map[string]interface{} `yaml:"volumes"`
	Services map[string]map[string]interface{} `yaml:"services"`
}

var reservedHostPorts = map[int]bool{
	22: true, 80: true, 443: true,
	3001: true, 3002: true, 3003: true,
	5432: true, 5433: true, 7000: true, 51820: true,
}

var (
	resourceNamePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`)
	shortPortPattern    = regexp.MustCompile(`^127\.0\.0\.1:(\d{1,5}):(\d{1,5})(/(tcp|udp))?$`)
)

// Service keys that give a container host-level access or reach into other projects.
// databaseCACertPath is the InfraBridge database CA certificate on every instance. It is the one
// bind mount allowed outside ./data, and only read-only. Must match planner.ts.
const databaseCACertPath = "/usr/local/share/infrabridge/postgres-ca.crt"

var forbiddenServiceKeys = []string{
	"devices", "device_cgroup_rules", "cgroup_parent", "runtime",
	"build", "security_opt", "sysctls", "volumes_from", "env_file", "extends",
}

// validateCompose checks a Compose file before the helper runs it as root.
// volumePrefix is the name the helper gives top-level volumes ("ib-<project>-<env>-"); a
// volume may carry a `name` only when it is exactly volumePrefix+key (the helper writes it).
// Pass "" to forbid volume names entirely, as the controller does.
func validateCompose(compose []byte, releaseDir string, volumePrefix string) error {
	var doc composeDocument
	if err := yaml.Unmarshal(compose, &doc); err != nil {
		return fmt.Errorf("invalid Compose YAML: %w", err)
	}
	if doc.Include != nil {
		return fmt.Errorf("top-level include is forbidden")
	}
	if doc.Configs != nil || doc.Secrets != nil {
		return fmt.Errorf("top-level configs and secrets are forbidden")
	}
	for netName, netCfg := range doc.Networks {
		if err := validateNetwork(netName, netCfg); err != nil {
			return err
		}
	}
	for volName, volCfg := range doc.Volumes {
		if err := validateNamedVolume(volName, volCfg, volumePrefix); err != nil {
			return err
		}
	}
	if len(doc.Services) == 0 {
		return fmt.Errorf("Compose file must define services")
	}

	for name, service := range doc.Services {
		if service == nil {
			return fmt.Errorf("service %q must be an object", name)
		}
		if priv, ok := service["privileged"]; ok {
			if priv == true || strings.EqualFold(fmt.Sprint(priv), "true") {
				return fmt.Errorf("service %q: privileged containers are forbidden", name)
			}
		}
		for _, field := range []string{"network_mode", "pid", "ipc", "userns_mode", "uts", "cgroup"} {
			if raw, ok := service[field]; ok {
				val := strings.ToLower(strings.TrimSpace(fmt.Sprint(raw)))
				if val == "host" || strings.HasPrefix(val, "container:") || strings.HasPrefix(val, "service:") {
					return fmt.Errorf("service %q: %s=%q is forbidden", name, field, val)
				}
			}
		}
		for _, forbidden := range forbiddenServiceKeys {
			if _, ok := service[forbidden]; ok {
				return fmt.Errorf("service %q: %s is forbidden", name, forbidden)
			}
		}
		if caps, ok := service["cap_add"]; ok {
			values, ok := stringValues(caps)
			if !ok {
				return fmt.Errorf("service %q: cap_add must be a list of strings", name)
			}
			for _, cap := range values {
				if cap != "NET_BIND_SERVICE" {
					return fmt.Errorf("service %q: capability %q is forbidden", name, cap)
				}
			}
		}
		image, ok := service["image"].(string)
		if !ok || !hasImageDigest(image) {
			return fmt.Errorf("service %q: image must include a sha256 digest", name)
		}
		if rawPorts, ok := service["ports"]; ok {
			if err := validatePorts(rawPorts, name); err != nil {
				return err
			}
		}
		if rawVolumes, ok := service["volumes"]; ok {
			if err := validateVolumes(rawVolumes, name, releaseDir); err != nil {
				return err
			}
		}
	}
	return nil
}

// Networks may only be plain project bridges: no external or named networks (they could be
// "host" or another project's network), no driver options and no custom address ranges.
func validateNetwork(name string, cfg map[string]interface{}) error {
	if !resourceNamePattern.MatchString(name) {
		return fmt.Errorf("network %q: invalid name", name)
	}
	for key, value := range cfg {
		switch key {
		case "labels", "internal":
		case "driver":
			if fmt.Sprint(value) != "bridge" {
				return fmt.Errorf("network %q: only the bridge driver is allowed", name)
			}
		default:
			return fmt.Errorf("network %q: %s is forbidden", name, key)
		}
	}
	return nil
}

// Named volumes may only be local volumes owned by this project: no external volumes, no
// names of other volumes, no driver options (which can bind any host path).
func validateNamedVolume(name string, cfg map[string]interface{}, volumePrefix string) error {
	if !resourceNamePattern.MatchString(name) {
		return fmt.Errorf("volume %q: invalid name", name)
	}
	for key, value := range cfg {
		switch key {
		case "labels":
		case "driver":
			if fmt.Sprint(value) != "local" {
				return fmt.Errorf("volume %q: only the local driver is allowed", name)
			}
		case "name":
			if volumePrefix == "" || fmt.Sprint(value) != volumePrefix+name {
				return fmt.Errorf("volume %q: name is forbidden", name)
			}
		default:
			return fmt.Errorf("volume %q: %s is forbidden", name, key)
		}
	}
	return nil
}

// Ports may only be published on loopback, one port at a time, outside the reserved list.
// Public traffic reaches applications through the InfraBridge tunnel, never a public host port.
func validatePorts(raw interface{}, serviceName string) error {
	ports, ok := raw.([]interface{})
	if !ok {
		return fmt.Errorf("service %q: ports must be a list", serviceName)
	}
	for _, entry := range ports {
		var hostPort int
		switch p := entry.(type) {
		case string:
			match := shortPortPattern.FindStringSubmatch(p)
			if match == nil {
				return fmt.Errorf("service %q: ports must look like 127.0.0.1:<hostPort>:<containerPort>", serviceName)
			}
			hostPort, _ = strconv.Atoi(match[1])
		case map[string]interface{}:
			for key := range p {
				switch key {
				case "target", "published", "host_ip", "protocol", "mode":
				default:
					return fmt.Errorf("service %q: port option %s is forbidden", serviceName, key)
				}
			}
			if fmt.Sprint(p["host_ip"]) != "127.0.0.1" {
				return fmt.Errorf("service %q: published ports must set host_ip 127.0.0.1", serviceName)
			}
			value, err := strconv.Atoi(fmt.Sprint(p["published"]))
			if err != nil {
				return fmt.Errorf("service %q: published must be a single port", serviceName)
			}
			hostPort = value
		default:
			return fmt.Errorf("service %q: invalid port entry", serviceName)
		}
		if hostPort < 1024 || hostPort > 65535 || reservedHostPorts[hostPort] {
			return fmt.Errorf("service %q: host port %d is not allowed", serviceName, hostPort)
		}
	}
	return nil
}

func composeHasPorts(compose []byte) bool {
	var doc composeDocument
	if err := yaml.Unmarshal(compose, &doc); err != nil {
		return false
	}
	for _, service := range doc.Services {
		if ports, ok := service["ports"]; ok && ports != nil {
			return true
		}
	}
	return false
}

func stringValues(value interface{}) ([]string, bool) {
	switch values := value.(type) {
	case []interface{}:
		result := make([]string, 0, len(values))
		for _, item := range values {
			text, ok := item.(string)
			if !ok {
				return nil, false
			}
			result = append(result, text)
		}
		return result, true
	case []string:
		return values, true
	default:
		return nil, false
	}
}

// Bind mounts may only mount ./data as a whole. A subdirectory is refused: a container could
// leave a symlink inside data/ (for example data/x -> /etc) that Docker would follow on the
// host the next time that subpath is mounted.
func validateVolumes(raw interface{}, serviceName, releaseDir string) error {
	volumes, ok := raw.([]interface{})
	if !ok {
		return fmt.Errorf("service %q: volumes must be a list", serviceName)
	}
	for _, entry := range volumes {
		var source, target, volumeType string
		readOnly := false
		switch volume := entry.(type) {
		case string:
			parts := strings.Split(volume, ":")
			if len(parts) < 2 {
				return fmt.Errorf("service %q: invalid volume %q", serviceName, volume)
			}
			source, target = parts[0], parts[1]
			if len(parts) >= 3 {
				for _, option := range strings.Split(parts[2], ",") {
					if option == "ro" {
						readOnly = true
					}
				}
			}
		case map[string]interface{}:
			readOnly, _ = volume["read_only"].(bool)
			if _, ok := volume["bind"]; ok {
				return fmt.Errorf("service %q: bind options are forbidden", serviceName)
			}
			source, _ = volume["source"].(string)
			target, _ = volume["target"].(string)
			volumeType, _ = volume["type"].(string)
			if target == "" {
				return fmt.Errorf("service %q: long-form volume requires a target", serviceName)
			}
		default:
			return fmt.Errorf("service %q: invalid volume entry", serviceName)
		}

		if strings.Contains(strings.ToLower(source+":"+target), "docker.sock") {
			return fmt.Errorf("service %q: docker.sock mounts are forbidden", serviceName)
		}
		if volumeType != "" && volumeType != "bind" && volumeType != "volume" && volumeType != "tmpfs" {
			return fmt.Errorf("service %q: unsupported volume type %q", serviceName, volumeType)
		}
		isBind := volumeType == "bind" || filepath.IsAbs(source) ||
			strings.HasPrefix(source, ".") || strings.HasPrefix(source, "~") ||
			strings.Contains(source, "/")
		if !isBind {
			continue
		}
		// The InfraBridge database CA certificate (public, root-owned) may be mounted read-only.
		if source == databaseCACertPath && readOnly && (volumeType == "" || volumeType == "bind") {
			continue
		}
		if source == "" || filepath.IsAbs(source) || filepath.Clean(source) != "data" {
			return fmt.Errorf("service %q: bind mounts may only mount ./data (from %s); use a named volume for anything else", serviceName, releaseDir)
		}
	}
	return nil
}

func hasImageDigest(image string) bool {
	at := strings.LastIndex(image, "@sha256:")
	if at <= 0 {
		return false
	}
	digest := image[at+len("@sha256:"):]
	if len(digest) != 64 {
		return false
	}
	for _, ch := range digest {
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return false
		}
	}
	return true
}
