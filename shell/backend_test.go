package main

import (
	"context"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func envValue(env []string, key string) string {
	prefix := key + "="
	for _, pair := range env {
		if strings.HasPrefix(pair, prefix) {
			return strings.TrimPrefix(pair, prefix)
		}
	}
	return ""
}

func TestBackendEnvironmentAppendsBundledNodeBinAsFallbackPath(t *testing.T) {
	tempDir := t.TempDir()
	nodeBinDir := filepath.Join(tempDir, "resources", "node", "bin")
	if err := os.MkdirAll(nodeBinDir, 0755); err != nil {
		t.Fatal(err)
	}
	bundledNode := filepath.Join(nodeBinDir, "node")
	userBin := filepath.Join(tempDir, "homebrew", "bin")
	t.Setenv("PATH", userBin+string(os.PathListSeparator)+"/usr/bin:/bin")

	cfg := config{
		resources: filepath.Join(tempDir, "resources"),
		dataDir:   filepath.Join(tempDir, "data"),
		node:      bundledNode,
	}
	env := cfg.backendEnvironment()
	gotPath := envValue(env, "PATH")
	parts := filepath.SplitList(gotPath)
	if len(parts) < 2 {
		t.Fatalf("expected PATH to contain user entries and fallback node bin, got %q", gotPath)
	}
	if parts[0] != userBin {
		t.Fatalf("expected user bin %q to stay ahead of bundled node bin, got PATH=%q", userBin, gotPath)
	}
	if parts[len(parts)-1] != nodeBinDir {
		t.Fatalf("expected bundled node bin %q appended at end of PATH, got PATH=%q", nodeBinDir, gotPath)
	}
	if gotBundled := envValue(env, "XTWORK_BUNDLED_NODE_BIN"); gotBundled != nodeBinDir {
		t.Fatalf("expected XTWORK_BUNDLED_NODE_BIN=%q, got %q", nodeBinDir, gotBundled)
	}

	// Idempotent when already present in PATH (does not duplicate or promote ahead of user entries).
	t.Setenv("PATH", userBin+string(os.PathListSeparator)+nodeBinDir)
	envSecond := cfg.backendEnvironment()
	gotSecondPath := envValue(envSecond, "PATH")
	if strings.Count(gotSecondPath, nodeBinDir) != 1 {
		t.Fatalf("expected no duplicate bundled node bin in PATH, got %q", gotSecondPath)
	}

	// Works when PATH is empty.
	t.Setenv("PATH", "")
	envEmpty := cfg.backendEnvironment()
	if gotEmptyPath := envValue(envEmpty, "PATH"); gotEmptyPath != nodeBinDir {
		t.Fatalf("expected PATH=%q when host PATH is empty, got %q", nodeBinDir, gotEmptyPath)
	}
}

func TestDesktopBackendQuitBeforeReady(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is needed for the desktop backend integration test")
	}
	dir := t.TempDir()
	entry := filepath.Join(dir, "pending.mjs")
	if err := os.WriteFile(entry, []byte("setInterval(() => {}, 1000)"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	server, err := startBackend(ctx, config{node: node, serverEntry: entry, dataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	server.stop()
	if ctx.Err() != nil {
		t.Fatal("quit waited for backend readiness")
	}
}

func TestDesktopBackendBootstrapAndRestart(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is needed for the desktop backend integration test")
	}
	dataDir := t.TempDir()
	entry := filepath.Join(dataDir, "server.mjs")
	if err := os.WriteFile(entry, []byte(testBackendJS), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("T3CODE_TELEMETRY_ENABLED", "true")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	b, err := startBackend(ctx, config{
		brand: branding{DisplayName: "Desktop Test"}, node: node, serverEntry: entry, dataDir: dataDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.stop)
	select {
	case err := <-b.ready:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	firstToken, err := b.bearerToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	res, err := http.Get(b.origin + "/crash")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	res.Body.Close()
	poll := time.NewTicker(50 * time.Millisecond)
	defer poll.Stop()
	var secondToken string
	for secondToken == "" || secondToken == firstToken {
		select {
		case <-ctx.Done():
			t.Fatal("server did not restart at the same origin")
		case <-poll.C:
			secondToken, _ = b.bearerToken(ctx)
		}
	}
	b.stop()
	if probeBackend(context.Background(), b.origin) {
		t.Fatal("server still accepts requests after desktop quit")
	}
}

const testBackendJS = `
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
const bootstrap = JSON.parse(readFileSync(0, "utf8"));
const expected = createHmac("sha256", bootstrap.desktopBootstrapSecret)
  .update("t3-desktop-bootstrap:" + Math.floor(Date.now() / (12 * 60 * 60 * 1000))).digest("hex");
if (process.argv.slice(2).join(" ") !== "--bootstrap-fd 0" ||
    process.env.T3CODE_TELEMETRY_ENABLED !== "false" || bootstrap.mode !== "desktop" ||
    bootstrap.host !== "127.0.0.1" || !bootstrap.noBrowser ||
    bootstrap.desktopBootstrapToken !== expected || bootstrap.t3Home !== process.env.XTWORK_DATA_DIR) {
  throw new Error("invalid desktop bootstrap");
}
createServer(async (req, res) => {
  if (req.url === "/.well-known/t3/environment") return res.end(JSON.stringify({ environmentId: "test" }));
  if (req.url === "/crash") return res.end("", () => process.exit(9));
  if (req.url === "/oauth/token" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const fields = new URLSearchParams(Buffer.concat(chunks).toString());
    if (fields.get("subject_token") === expected && fields.get("client_device_type") === "desktop") {
      return res.end(JSON.stringify({ access_token: "test-session-" + process.pid }));
    }
  }
  res.writeHead(404).end();
}).listen(bootstrap.port, bootstrap.host);
`
