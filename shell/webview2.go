package main

import (
	"log"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"

	"github.com/egoist/mygo"
)

const (
	webView2RecommendedMajor = 110
	webView2DownloadURL      = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
	webView2BrowserExe       = "msedgewebview2.exe"
	webView2ClientDir        = "EBWebView"
	webView2ClientDLL        = "EmbeddedBrowserWebView.dll"
)

var (
	webView2ChannelGUIDs = []string{
		"{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
		"{2CD8A007-E189-409D-A2C8-9AF4EF3C72AA}",
		"{0D50BFEC-CD6A-4F9A-964C-C7416E3ACB10}",
		"{65C35B14-6C1D-4122-AC46-7148CC9D6497}",
	}
	embeddedVersionPattern = regexp.MustCompile(`\d+\.\d+\.\d+\.\d+`)
)

type webView2HealthStatus string

const (
	webView2HealthOK       webView2HealthStatus = "ok"
	webView2HealthOutdated webView2HealthStatus = "outdated"
	webView2HealthMissing  webView2HealthStatus = "missing"
)

type webView2Assessment struct {
	status       webView2HealthStatus
	version      string
	majorVersion int
}

func webView2ArchDir(goarch string) string {
	switch goarch {
	case "arm64":
		return "arm64"
	case "386":
		return "x86"
	default:
		return "x64"
	}
}

func webView2ClientDLLPath(dir, goarch string) string {
	if strings.TrimSpace(dir) == "" {
		return ""
	}
	if _, err := os.Stat(filepath.Join(dir, webView2BrowserExe)); err != nil {
		return ""
	}
	dll := filepath.Join(dir, webView2ClientDir, webView2ArchDir(goarch), webView2ClientDLL)
	if _, err := os.Stat(dll); err != nil {
		return ""
	}
	return dll
}

func extractWebView2VersionFromPath(dir string) string {
	base := filepath.Base(filepath.Clean(dir))
	if _, ok := parseWebView2Version(base); ok {
		return base
	}
	if match := embeddedVersionPattern.FindString(base); match != "" {
		if _, ok := parseWebView2Version(match); ok {
			return match
		}
	}
	return ""
}

func resolveInstalledWebView2Version(
	fixedDir string,
	goarch string,
	readReg func(machine bool, path, name string) string,
	hasRuntime func(dir, arch string) bool,
) string {
	if strings.TrimSpace(fixedDir) != "" {
		if !hasRuntime(fixedDir, goarch) {
			return ""
		}
		return extractWebView2VersionFromPath(fixedDir)
	}
	for _, guid := range webView2ChannelGUIDs {
		bestDir := ""
		bestMachine := false
		var bestDirParts []int
		for _, machine := range []bool{true, false} {
			dir := readReg(machine, `SOFTWARE\Microsoft\EdgeUpdate\ClientState\`+guid, webView2ClientDir)
			if dir == "" || !hasRuntime(dir, goarch) {
				continue
			}
			dirParts, _ := parseWebView2Version(filepath.Base(filepath.Clean(dir)))
			if bestDir == "" || compareWebView2Versions(dirParts, bestDirParts) > 0 {
				bestDir = dir
				bestMachine = machine
				bestDirParts = dirParts
			}
		}
		if bestDir != "" {
			if ver := extractWebView2VersionFromPath(bestDir); ver != "" {
				return ver
			}
			ver := readReg(bestMachine, `SOFTWARE\Microsoft\EdgeUpdate\Clients\`+guid, "pv")
			if _, ok := parseWebView2Version(ver); ok {
				return strings.TrimSpace(ver)
			}
			return ""
		}
	}
	return ""
}

func parseWebView2Version(raw string) ([]int, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "0.0.0.0" {
		return nil, false
	}
	parts := strings.Split(trimmed, ".")
	nums := make([]int, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			return nil, false
		}
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return nil, false
		}
		nums = append(nums, n)
	}
	if len(nums) == 0 || nums[0] == 0 {
		return nil, false
	}
	return nums, true
}

func compareWebView2Versions(a, b []int) int {
	n := len(a)
	if len(b) > n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		var x, y int
		if i < len(a) {
			x = a[i]
		}
		if i < len(b) {
			y = b[i]
		}
		if x < y {
			return -1
		}
		if x > y {
			return 1
		}
	}
	return 0
}

func selectBestWebView2Version(candidates []string) string {
	best := ""
	var bestParts []int
	for _, candidate := range candidates {
		parts, ok := parseWebView2Version(candidate)
		if !ok {
			continue
		}
		if best == "" || compareWebView2Versions(parts, bestParts) > 0 {
			best = strings.TrimSpace(candidate)
			bestParts = parts
		}
	}
	return best
}

func evaluateWebView2Runtime(goos string, available bool, installedVersion string) webView2Assessment {
	if goos != "windows" {
		return webView2Assessment{status: webView2HealthOK}
	}
	if !available {
		return webView2Assessment{status: webView2HealthMissing}
	}
	parts, ok := parseWebView2Version(installedVersion)
	if !ok {
		return webView2Assessment{status: webView2HealthOK}
	}
	major := parts[0]
	if major < webView2RecommendedMajor {
		return webView2Assessment{
			status:       webView2HealthOutdated,
			version:      strings.TrimSpace(installedVersion),
			majorVersion: major,
		}
	}
	return webView2Assessment{
		status:       webView2HealthOK,
		version:      strings.TrimSpace(installedVersion),
		majorVersion: major,
	}
}

func (d *Desktop) checkWebView2Runtime() bool {
	if runtime.GOOS != "windows" {
		d.webViewReady.Store(true)
		return true
	}
	assessment := evaluateWebView2Runtime(runtime.GOOS, mygo.WebViewAvailable(), detectWindowsWebView2Version())
	switch assessment.status {
	case webView2HealthMissing:
		d.webViewReady.Store(false)
		log.Printf("Microsoft Edge WebView2 Runtime is missing; download at %s", webView2DownloadURL)
		res, err := mygo.Dialog.Message(mygo.MessageOptions{
			Type:    mygo.MessageError,
			Title:   d.brand.DisplayName,
			Message: "未检测到 Microsoft Edge WebView2 运行时",
			Detail: d.brand.DisplayName +
				" 需要 Microsoft Edge WebView2 运行时才能显示界面。\n\n官方下载地址：\n" +
				webView2DownloadURL +
				"\n\n点击「下载 WebView2」打开微软官方下载页面安装后重新启动应用。",
			Buttons:       []string{"下载 WebView2", "退出"},
			DefaultButton: 0,
			CancelButton:  1,
		})
		if err == nil && res.Button == 0 {
			if openErr := mygo.Shell.OpenExternal(webView2DownloadURL); openErr != nil {
				log.Printf("failed to open WebView2 download URL %s: %v", webView2DownloadURL, openErr)
				_, _ = mygo.Dialog.Message(mygo.MessageOptions{
					Type:          mygo.MessageWarning,
					Title:         d.brand.DisplayName,
					Message:       "无法自动打开浏览器",
					Detail:        "请手动在浏览器中打开以下地址下载并安装 Microsoft Edge WebView2 运行时：\n\n" + webView2DownloadURL,
					Buttons:       []string{"确定"},
					DefaultButton: 0,
					CancelButton:  0,
				})
			}
		}
		mygo.App.Quit()
		return false
	case webView2HealthOutdated:
		log.Printf(
			"Microsoft Edge WebView2 Runtime %s is older than recommended Chromium %d; built-in compatibility polyfills active (update: %s)",
			assessment.version,
			webView2RecommendedMajor,
			webView2DownloadURL,
		)
	}
	d.webViewReady.Store(true)
	return true
}
