package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseWebView2Version(t *testing.T) {
	for _, tc := range []struct {
		raw   string
		ok    bool
		major int
	}{
		{"103.0.1264.37", true, 103},
		{"131.0.2903.70", true, 131},
		{" 110.0.1587.41 ", true, 110},
		{"", false, 0},
		{"0.0.0.0", false, 0},
		{"0.1.2.3", false, 0},
		{"invalid", false, 0},
		{"103..1264", false, 0},
		{"-1.0.0.0", false, 0},
	} {
		parts, ok := parseWebView2Version(tc.raw)
		if ok != tc.ok {
			t.Errorf("parseWebView2Version(%q) ok = %v, want %v", tc.raw, ok, tc.ok)
			continue
		}
		if ok && parts[0] != tc.major {
			t.Errorf("parseWebView2Version(%q) major = %d, want %d", tc.raw, parts[0], tc.major)
		}
	}
}

func TestExtractWebView2VersionFromPath(t *testing.T) {
	for _, tc := range []struct {
		path string
		want string
	}{
		{`/opt/wv2/103.0.1264.37`, "103.0.1264.37"},
		{`/opt/wv2/Microsoft.WebView2.FixedVersionRuntime.103.0.1264.37.x64`, "103.0.1264.37"},
		{`/opt/wv2/Microsoft.WebView2.FixedVersionRuntime.131.0.2903.70.arm64`, "131.0.2903.70"},
		{`/opt/wv2/custom-folder`, ""},
	} {
		if got := extractWebView2VersionFromPath(tc.path); got != tc.want {
			t.Errorf("extractWebView2VersionFromPath(%q) = %q, want %q", tc.path, got, tc.want)
		}
	}
}

func TestResolveInstalledWebView2VersionMatchesLiveFiles(t *testing.T) {
	tmp := t.TempDir()
	makeRuntime := func(name string) string {
		dir := filepath.Join(tmp, name)
		dllDir := filepath.Join(dir, webView2ClientDir, "x64")
		if err := os.MkdirAll(dllDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, webView2BrowserExe), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dllDir, webView2ClientDLL), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	staleMachineDir := filepath.Join(tmp, "131.0.2903.70")
	liveUserDir := makeRuntime("103.0.1264.37")
	fixedDir := makeRuntime("Microsoft.WebView2.FixedVersionRuntime.103.0.1264.37.x64")
	stableClientState := `SOFTWARE\Microsoft\EdgeUpdate\ClientState\` + webView2ChannelGUIDs[0]

	reg := func(machine bool, path, name string) string {
		if path == stableClientState && name == webView2ClientDir {
			if machine {
				return staleMachineDir
			}
			return liveUserDir
		}
		return ""
	}
	hasRuntime := func(dir, arch string) bool {
		return webView2ClientDLLPath(dir, arch) != ""
	}

	if got := resolveInstalledWebView2Version("", "amd64", reg, hasRuntime); got != "103.0.1264.37" {
		t.Fatalf("stale HKLM + live HKCU = %q, want %q", got, "103.0.1264.37")
	}
	if got := resolveInstalledWebView2Version(fixedDir, "amd64", reg, hasRuntime); got != "103.0.1264.37" {
		t.Fatalf("fixed version dir = %q, want %q", got, "103.0.1264.37")
	}
	if got := resolveInstalledWebView2Version(staleMachineDir, "amd64", reg, hasRuntime); got != "" {
		t.Fatalf("missing fixed version dir = %q, want empty", got)
	}

	unversionedStableDir := makeRuntime("runtime-current")
	betaDir := makeRuntime("131.0.2903.70")
	betaClientState := `SOFTWARE\Microsoft\EdgeUpdate\ClientState\` + webView2ChannelGUIDs[1]
	stableClients := `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webView2ChannelGUIDs[0]

	regStableNoVersion := func(machine bool, path, name string) string {
		if path == stableClientState && name == webView2ClientDir && machine {
			return unversionedStableDir
		}
		if path == betaClientState && name == webView2ClientDir && machine {
			return betaDir
		}
		return ""
	}
	if got := resolveInstalledWebView2Version("", "amd64", regStableNoVersion, hasRuntime); got != "" {
		t.Fatalf("valid unversioned Stable without pv + Beta 131 = %q, want empty", got)
	}

	regStableWithPv := func(machine bool, path, name string) string {
		if path == stableClients && name == "pv" && machine {
			return "103.0.1264.37"
		}
		return regStableNoVersion(machine, path, name)
	}
	if got := resolveInstalledWebView2Version("", "amd64", regStableWithPv, hasRuntime); got != "103.0.1264.37" {
		t.Fatalf("valid unversioned Stable with pv + Beta 131 = %q, want %q", got, "103.0.1264.37")
	}
}

func TestSelectBestWebView2Version(t *testing.T) {
	got := selectBestWebView2Version([]string{"", "0.0.0.0", "103.0.1264.37", "103.0.1264.99", "99.0.1.0"})
	if got != "103.0.1264.99" {
		t.Fatalf("selectBestWebView2Version = %q, want %q", got, "103.0.1264.99")
	}
	if got := selectBestWebView2Version([]string{"", "0.0.0.0", "bad"}); got != "" {
		t.Fatalf("selectBestWebView2Version invalid = %q, want empty", got)
	}
}

func TestEvaluateWebView2Runtime(t *testing.T) {
	if res := evaluateWebView2Runtime("darwin", false, ""); res.status != webView2HealthOK {
		t.Fatalf("darwin status = %q, want ok", res.status)
	}
	if res := evaluateWebView2Runtime("windows", false, ""); res.status != webView2HealthMissing {
		t.Fatalf("windows missing status = %q, want missing", res.status)
	}
	res := evaluateWebView2Runtime("windows", true, "103.0.1264.37")
	if res.status != webView2HealthOutdated || res.majorVersion != 103 || res.version != "103.0.1264.37" {
		t.Fatalf("windows outdated = %+v, want outdated major 103", res)
	}
	if res := evaluateWebView2Runtime("windows", true, "110.0.1587.41"); res.status != webView2HealthOK || res.majorVersion != 110 {
		t.Fatalf("windows 110 = %+v, want ok major 110", res)
	}
	if res := evaluateWebView2Runtime("windows", true, ""); res.status != webView2HealthOK {
		t.Fatalf("windows available unknown version = %+v, want ok", res)
	}
}

func TestOpenWindowBlockedWhenWebViewNotReady(t *testing.T) {
	d := &Desktop{brand: branding{Name: "Test", DisplayName: "Test"}}
	d.openWindow(d.brand)
	if d.currentWindow() != nil {
		t.Fatalf("expected nil window when webViewReady is false")
	}
	d.RevealWindow()
	if d.currentWindow() != nil {
		t.Fatalf("expected RevealWindow to stay no-op when webViewReady is false")
	}
}
