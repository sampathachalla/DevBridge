package collector

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const AgentVersion = "0.2.0"

var validServiceName = regexp.MustCompile(`^[a-zA-Z0-9._@-]+$`)
var validContainerID = regexp.MustCompile(`^[a-zA-Z0-9_.-]+$`)

type SystemInfo struct {
	Hostname               string   `json:"hostname"`
	OSName                 string   `json:"osName"`
	OSVersion              string   `json:"osVersion"`
	KernelVersion          string   `json:"kernelVersion"`
	Arch                   string   `json:"arch"`
	CPUModel               string   `json:"cpuModel"`
	CPUCount               int      `json:"cpuCount"`
	MemTotalBytes          uint64   `json:"memTotalBytes"`
	SwapTotalBytes         uint64   `json:"swapTotalBytes"`
	PublicIps              []string `json:"publicIps"`
	PrivateIps             []string `json:"privateIps"`
	DockerInstalled        bool     `json:"dockerInstalled"`
	DockerVersion          string   `json:"dockerVersion,omitempty"`
	DockerComposeAvailable bool     `json:"dockerComposeAvailable"`
	AgentVersion           string   `json:"agentVersion"`
}

type MetricsSample struct {
	Timestamp      string  `json:"timestamp"`
	CPUPercent     float64 `json:"cpuPercent"`
	CPUCount       int     `json:"cpuCount"`
	Load1m         float64 `json:"load1m"`
	Load5m         float64 `json:"load5m"`
	Load15m        float64 `json:"load15m"`
	MemTotalBytes  uint64  `json:"memTotalBytes"`
	MemUsedBytes   uint64  `json:"memUsedBytes"`
	MemAvailBytes  uint64  `json:"memAvailBytes"`
	MemPercent     float64 `json:"memPercent"`
	SwapTotalBytes uint64  `json:"swapTotalBytes"`
	SwapUsedBytes  uint64  `json:"swapUsedBytes"`
	DiskTotalBytes uint64  `json:"diskTotalBytes"`
	DiskUsedBytes  uint64  `json:"diskUsedBytes"`
	DiskAvailBytes uint64  `json:"diskAvailBytes"`
	DiskPercent    float64 `json:"diskPercent"`
	NetRxBytes     uint64  `json:"netRxBytes"`
	NetTxBytes     uint64  `json:"netTxBytes"`
	UptimeSeconds  uint64  `json:"uptimeSeconds"`
	ProcessCount   int     `json:"processCount"`
	AgentMemBytes  uint64  `json:"agentMemBytes"`
}

type ContainerInfo struct {
	ContainerID    string   `json:"containerId"`
	Name           string   `json:"name"`
	Image          string   `json:"image"`
	State          string   `json:"state"`
	Status         string   `json:"status"`
	Health         string   `json:"health,omitempty"`
	RestartCount   int      `json:"restartCount"`
	CreatedAt      string   `json:"createdAt"`
	Ports          []string `json:"ports"`
	ComposeProject string   `json:"composeProject,omitempty"`
}

type ServiceInfo struct {
	Name         string `json:"name"`
	Description  string `json:"description"`
	ActiveState  string `json:"activeState"`
	SubState     string `json:"subState"`
	EnabledState string `json:"enabledState"`
	MainPID      int    `json:"mainPid"`
}

type CPUTracker struct {
	prevTotal uint64
	prevIdle  uint64
}

func (t *CPUTracker) SamplePercent() float64 {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0
	}
	lines := strings.Split(string(data), "\n")
	if len(lines) == 0 {
		return 0
	}
	fields := strings.Fields(lines[0])
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0
	}
	var total, idle uint64
	for i := 1; i < len(fields); i++ {
		val, _ := strconv.ParseUint(fields[i], 10, 64)
		total += val
		if i == 4 || i == 5 {
			idle += val
		}
	}
	if t.prevTotal == 0 {
		t.prevTotal = total
		t.prevIdle = idle
		return 0
	}
	dt := total - t.prevTotal
	di := idle - t.prevIdle
	t.prevTotal = total
	t.prevIdle = idle
	if dt == 0 {
		return 0
	}
	pct := float64(dt-di) / float64(dt) * 100.0
	if pct < 0 {
		return 0
	}
	return float64(int(pct*100)) / 100
}

func CollectMetrics(cpu *CPUTracker) MetricsSample {
	m := MetricsSample{
		Timestamp: time.Now().UTC().Format(time.RFC3339),
		CPUPercent: cpu.SamplePercent(),
		CPUCount:  runtime.NumCPU(),
	}

	if loadData, err := os.ReadFile("/proc/loadavg"); err == nil {
		f := strings.Fields(string(loadData))
		if len(f) >= 3 {
			m.Load1m, _ = strconv.ParseFloat(f[0], 64)
			m.Load5m, _ = strconv.ParseFloat(f[1], 64)
			m.Load15m, _ = strconv.ParseFloat(f[2], 64)
		}
	}

	memTotal, memAvail, swapTotal, swapFree := readMemInfo()
	m.MemTotalBytes = memTotal
	m.MemAvailBytes = memAvail
	if memTotal >= memAvail {
		m.MemUsedBytes = memTotal - memAvail
	}
	if memTotal > 0 {
		m.MemPercent = float64(int((float64(m.MemUsedBytes)/float64(memTotal)*100)*100)) / 100
	}
	m.SwapTotalBytes = swapTotal
	if swapTotal >= swapFree {
		m.SwapUsedBytes = swapTotal - swapFree
	}

	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err == nil {
		m.DiskTotalBytes = st.Blocks * uint64(st.Bsize)
		m.DiskAvailBytes = st.Bavail * uint64(st.Bsize)
		m.DiskUsedBytes = m.DiskTotalBytes - (st.Bfree * uint64(st.Bsize))
		if m.DiskTotalBytes > 0 {
			m.DiskPercent = float64(int((float64(m.DiskUsedBytes)/float64(m.DiskTotalBytes)*100)*100)) / 100
		}
	}

	m.NetRxBytes, m.NetTxBytes = readNetDev()
	m.UptimeSeconds = readUptime()
	m.ProcessCount = countProcs()
	m.AgentMemBytes = readSelfRSS()
	return m
}

func CollectSystemInfo() SystemInfo {
	host, _ := os.Hostname()
	osName, osVer := readOSRelease()
	kernel := ""
	if out, err := exec.Command("uname", "-r").Output(); err == nil {
		kernel = strings.TrimSpace(string(out))
	}
	arch := runtime.GOARCH
	if out, err := exec.Command("uname", "-m").Output(); err == nil {
		arch = strings.TrimSpace(string(out))
	}
	memTotal, _, swapTotal, _ := readMemInfo()
	pub, priv := collectIPs()
	dockerVer := getDockerVersion()
	composeAvail := false
	if exec.Command("docker", "compose", "version").Run() == nil {
		composeAvail = true
	}

	return SystemInfo{
		Hostname:               host,
		OSName:                 osName,
		OSVersion:              osVer,
		KernelVersion:          kernel,
		Arch:                   arch,
		CPUModel:               readCPUModel(),
		CPUCount:               runtime.NumCPU(),
		MemTotalBytes:          memTotal,
		SwapTotalBytes:         swapTotal,
		PublicIps:              pub,
		PrivateIps:             priv,
		DockerInstalled:        dockerVer != "",
		DockerVersion:          dockerVer,
		DockerComposeAvailable: composeAvail,
		AgentVersion:           AgentVersion,
	}
}

func dockerHTTPClient() *http.Client {
	return &http.Client{
		Timeout: 4 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/docker.sock")
			},
		},
	}
}

func getDockerVersion() string {
	resp, err := dockerHTTPClient().Get("http://localhost/version")
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return ""
	}
	var v struct {
		Version string `json:"Version"`
	}
	if json.NewDecoder(resp.Body).Decode(&v) == nil {
		return v.Version
	}
	return ""
}

func CollectContainers() []ContainerInfo {
	resp, err := dockerHTTPClient().Get("http://localhost/containers/json?all=true")
	if err != nil {
		return []ContainerInfo{}
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return []ContainerInfo{}
	}

	var raw []struct {
		ID      string            `json:"Id"`
		Names   []string          `json:"Names"`
		Image   string            `json:"Image"`
		State   string            `json:"State"`
		Status  string            `json:"Status"`
		Created int64             `json:"Created"`
		Labels  map[string]string `json:"Labels"`
		Ports   []struct {
			PrivatePort int    `json:"PrivatePort"`
			PublicPort  int    `json:"PublicPort"`
			Type        string `json:"Type"`
		} `json:"Ports"`
	}
	if json.NewDecoder(resp.Body).Decode(&raw) != nil {
		return []ContainerInfo{}
	}

	out := make([]ContainerInfo, 0, len(raw))
	for _, c := range raw {
		name := c.ID[:12]
		if len(c.Names) > 0 {
			name = strings.TrimPrefix(c.Names[0], "/")
		}
		var ports []string
		for _, p := range c.Ports {
			if p.PublicPort > 0 {
				ports = append(ports, fmt.Sprintf("%d->%d/%s", p.PublicPort, p.PrivatePort, p.Type))
			} else {
				ports = append(ports, fmt.Sprintf("%d/%s", p.PrivatePort, p.Type))
			}
		}
		health := ""
		if strings.Contains(c.Status, "(healthy)") {
			health = "healthy"
		} else if strings.Contains(c.Status, "(unhealthy)") {
			health = "unhealthy"
		}
		out = append(out, ContainerInfo{
			ContainerID:    c.ID[:12],
			Name:           name,
			Image:          c.Image,
			State:          c.State,
			Status:         c.Status,
			Health:         health,
			CreatedAt:      time.Unix(c.Created, 0).UTC().Format(time.RFC3339),
			Ports:          ports,
			ComposeProject: c.Labels["com.docker.compose.project"],
		})
	}
	return out
}

func CollectServices() []ServiceInfo {
	out, err := exec.Command("systemctl", "list-units", "--type=service", "--state=running,failed", "--no-pager", "--no-legend", "--plain").Output()
	if err != nil {
		return []ServiceInfo{}
	}
	var services []ServiceInfo
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 5 {
			continue
		}
		name := fields[0]
		services = append(services, ServiceInfo{
			Name:        name,
			ActiveState: fields[2],
			SubState:    fields[3],
			Description: strings.Join(fields[4:], " "),
		})
		if len(services) >= 60 {
			break
		}
	}
	return services
}

func FetchContainerLogs(containerID string, tail int) (string, error) {
	if !validContainerID.MatchString(containerID) {
		return "", fmt.Errorf("invalid container id")
	}
	if tail <= 0 || tail > 500 {
		tail = 100
	}
	url := fmt.Sprintf("http://localhost/containers/%s/logs?stdout=1&stderr=1&tail=%d", containerID, tail)
	resp, err := dockerHTTPClient().Get(url)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return "", err
	}
	return stripDockerLogHeaders(raw), nil
}

func FetchServiceLogs(serviceName string, tail int) (string, error) {
	if !validServiceName.MatchString(serviceName) {
		return "", fmt.Errorf("invalid service name")
	}
	if tail <= 0 || tail > 500 {
		tail = 100
	}
	out, err := exec.Command("journalctl", "-u", serviceName, "-n", strconv.Itoa(tail), "--no-pager").CombinedOutput()
	if err != nil {
		return string(out), err
	}
	return string(out), nil
}

func stripDockerLogHeaders(raw []byte) string {
	var b strings.Builder
	i := 0
	for i+8 <= len(raw) {
		// Docker multiplexed stream header: [stream_type(1), 0, 0, 0, size(4 big-endian)]
		if (raw[i] == 1 || raw[i] == 2) && raw[i+1] == 0 && raw[i+2] == 0 && raw[i+3] == 0 {
			size := int(raw[i+4])<<24 | int(raw[i+5])<<16 | int(raw[i+6])<<8 | int(raw[i+7])
			i += 8
			if i+size <= len(raw) {
				b.Write(raw[i : i+size])
				i += size
				continue
			}
		}
		return string(raw)
	}
	if b.Len() == 0 {
		return string(raw)
	}
	return b.String()
}

func readMemInfo() (total, avail, swapTotal, swapFree uint64) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		val, _ := strconv.ParseUint(fields[1], 10, 64)
		val *= 1024
		switch fields[0] {
		case "MemTotal:":
			total = val
		case "MemAvailable:":
			avail = val
		case "SwapTotal:":
			swapTotal = val
		case "SwapFree:":
			swapFree = val
		}
	}
	return
}

func readNetDev() (rx, tx uint64) {
	f, err := os.Open("/proc/net/dev")
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.Contains(line, ":") {
			continue
		}
		parts := strings.SplitN(line, ":", 2)
		iface := strings.TrimSpace(parts[0])
		if iface == "lo" {
			continue
		}
		fields := strings.Fields(parts[1])
		if len(fields) >= 9 {
			r, _ := strconv.ParseUint(fields[0], 10, 64)
			t, _ := strconv.ParseUint(fields[8], 10, 64)
			rx += r
			tx += t
		}
	}
	return
}

func readUptime() uint64 {
	data, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0
	}
	f, _ := strconv.ParseFloat(fields[0], 64)
	return uint64(f)
}

func countProcs() int {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 0
	}
	c := 0
	for _, e := range entries {
		if e.IsDir() && len(e.Name()) > 0 && e.Name()[0] >= '0' && e.Name()[0] <= '9' {
			c++
		}
	}
	return c
}

func readSelfRSS() uint64 {
	data, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(data))
	if len(fields) < 2 {
		return 0
	}
	pages, _ := strconv.ParseUint(fields[1], 10, 64)
	return pages * uint64(os.Getpagesize())
}

func readOSRelease() (name, version string) {
	f, err := os.Open("/etc/os-release")
	if err != nil {
		return runtime.GOOS, ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "NAME=") {
			name = strings.Trim(strings.TrimPrefix(line, "NAME="), "\"")
		} else if strings.HasPrefix(line, "VERSION_ID=") {
			version = strings.Trim(strings.TrimPrefix(line, "VERSION_ID="), "\"")
		}
	}
	return
}

func readCPUModel() string {
	f, err := os.Open("/proc/cpuinfo")
	if err != nil {
		return ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "model name") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) == 2 {
				return strings.TrimSpace(parts[1])
			}
		}
	}
	return runtime.GOARCH
}

func collectIPs() (pub, priv []string) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP.To4() == nil {
				continue
			}
			ip := ipNet.IP
			if ip.IsPrivate() {
				priv = append(priv, ip.String())
			} else {
				pub = append(pub, ip.String())
			}
		}
	}
	return
}
