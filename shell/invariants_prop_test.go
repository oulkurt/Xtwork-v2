package main

import (
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

func propSeedShell(t *testing.T, fallback uint64) (uint64, *rand.Rand) {
	t.Helper()
	seed := fallback
	if raw := strings.TrimSpace(os.Getenv("XTWORK_PROP_SEED")); raw != "" {
		if parsed, err := strconv.ParseUint(raw, 10, 64); err == nil {
			seed = parsed
		}
	}
	return seed, rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
}

func randomPathSegment(rng *rand.Rand) string {
	tokens := []string{
		"bin", "Node", "Program Files", "usr", "local", "tools", "v2",
		".", "..", "小瞳", "sub_dir", "a", "x64",
	}
	return tokens[rng.IntN(len(tokens))]
}

func randomPathEntry(rng *rand.Rand, goos string) string {
	n := 1 + rng.IntN(5)
	parts := make([]string, 0, n)
	for range n {
		parts = append(parts, randomPathSegment(rng))
	}
	sep := "/"
	if goos == "windows" && rng.IntN(2) == 0 {
		sep = `\`
	}
	var b strings.Builder
	if goos == "windows" {
		switch rng.IntN(5) {
		case 0:
			b.WriteString(`C:\`)
		case 1:
			b.WriteString(`c:/`)
		case 2:
			b.WriteString(`\\server\share\`)
		case 3:
			b.WriteString(`\`)
		}
	} else if rng.IntN(3) != 0 {
		b.WriteString("/")
	}
	for i, part := range parts {
		if i > 0 {
			b.WriteString(sep)
			if rng.IntN(3) == 0 {
				b.WriteString(sep)
			}
		}
		b.WriteString(part)
	}
	if rng.IntN(2) == 0 {
		b.WriteString(sep)
	}
	out := b.String()
	if goos == "windows" && rng.IntN(3) == 0 {
		out = `"` + out + `"`
	}
	if rng.IntN(4) == 0 {
		out = "  " + out + "  "
	}
	return out
}

func TestPropPathCleaningAndFallback(t *testing.T) {
	seed, rng := propSeedShell(t, 0x51a01)
	oses := []string{"darwin", "linux", "windows"}

	for iter := range 300 {
		goos := oses[rng.IntN(len(oses))]
		entry := randomPathEntry(rng, goos)
		once := cleanPathEntryForOS(entry, goos)
		twice := cleanPathEntryForOS(once, goos)
		if once != twice {
			t.Fatalf("seed=%d iter=%d goos=%s not idempotent: input=%q once=%q twice=%q", seed, iter, goos, entry, once, twice)
		}

		sep := pathListSeparatorForOS(goos)
		rawList := make([]string, 0, 6)
		for range 1 + rng.IntN(5) {
			rawList = append(rawList, randomPathEntry(rng, goos))
		}
		current := strings.Join(rawList, sep)
		fallback := randomPathEntry(rng, goos)
		if rng.IntN(5) == 0 {
			fallback = `""`
		}
		res1 := appendFallbackPathForOS(current, fallback, goos)
		res2 := appendFallbackPathForOS(res1, fallback, goos)
		if res1 != res2 {
			t.Fatalf("seed=%d iter=%d goos=%s appendFallbackPathForOS not idempotent: cur=%q fb=%q r1=%q r2=%q", seed, iter, goos, current, fallback, res1, res2)
		}
		cleanedFb := cleanPathEntryForOS(fallback, goos)
		if cleanedFb == "" {
			if res1 != current {
				t.Fatalf("seed=%d iter=%d goos=%s empty fallback mutated path: cur=%q fb=%q res=%q", seed, iter, goos, current, fallback, res1)
			}
			continue
		}
		entries := strings.Split(res1, sep)
		if entries[len(entries)-1] != cleanedFb {
			t.Fatalf("seed=%d iter=%d goos=%s fallback not last: fb=%q entries=%q", seed, iter, goos, cleanedFb, entries)
		}
		seen := make(map[string]struct{}, len(entries))
		for _, item := range entries {
			if item == "" {
				t.Fatalf("seed=%d iter=%d goos=%s empty path entry in %q", seed, iter, goos, res1)
			}
			key := normalizePathKeyForOS(item, goos)
			if _, dup := seen[key]; dup {
				t.Fatalf("seed=%d iter=%d goos=%s duplicate canonical key %q in %q", seed, iter, goos, key, res1)
			}
			seen[key] = struct{}{}
		}
	}

	if got := cleanPathEntryForOS(`C:\Program Files\\Node\.`, "windows"); got != `C:\Program Files\Node` {
		t.Fatalf("expected collapsed windows path, got %q", got)
	}
	if got := cleanPathEntryForOS(`C:\Program Files\Old\..\Node\`, "windows"); got != `C:\Program Files\Node` {
		t.Fatalf("expected dotdot collapsed windows path, got %q", got)
	}
	if got := cleanPathEntryForOS(`a\`, "windows"); got != `a` {
		t.Fatalf("expected short trailing slash trimmed, got %q", got)
	}
	if got := appendFallbackPathForOS(`C:\Windows\System32`, `""`, "windows"); got != `C:\Windows\System32` {
		t.Fatalf("expected no trailing semicolon on quoted empty fallback, got %q", got)
	}

	tmp := t.TempDir()
	cfg := config{
		node:      filepath.Join(tmp, "node", "bin", "node"),
		resources: tmp,
		dataDir:   filepath.Join(tmp, "data"),
		brandFile: filepath.Join(tmp, "brand.json"),
	}
	for iter := range 100 {
		goos := oses[rng.IntN(len(oses))]
		environ := []string{
			"T3CODE_TELEMETRY_ENABLED=true",
			"PATH=/usr/bin",
			"Path=/custom/path",
			"path=/lower/path",
			"USER_KEEP=ok",
		}
		out := buildBackendEnvironment(cfg, environ, goos)
		if got := envValue(out, "T3CODE_TELEMETRY_ENABLED"); got != "false" {
			t.Fatalf("seed=%d iter=%d goos=%s telemetry not forced false: %q", seed, iter, goos, got)
		}
		if got := envValue(out, "USER_KEEP"); got != "ok" {
			t.Fatalf("seed=%d iter=%d goos=%s USER_KEEP lost", seed, iter, goos)
		}
		pathKeys := 0
		for _, pair := range out {
			k, _, _ := strings.Cut(pair, "=")
			if strings.EqualFold(k, "PATH") {
				pathKeys++
			}
		}
		if goos == "windows" && pathKeys != 1 {
			t.Fatalf("seed=%d iter=%d windows expected single merged PATH, got %d", seed, iter, pathKeys)
		}
		if goos != "windows" && pathKeys != 3 {
			t.Fatalf("seed=%d iter=%d posix expected Path/path preserved alongside PATH, got %d", seed, iter, pathKeys)
		}
	}
}

func TestPropTrayLifecycleExhaustiveAndTraces(t *testing.T) {
	seed, rng := propSeedShell(t, 0x51a02)
	oses := []string{"darwin", "linux", "windows"}
	bools := []bool{false, true}

	states := 0
	for _, goos := range oses {
		for _, trayActive := range bools {
			for _, quitting := range bools {
				for _, starting := range bools {
					for _, opening := range bools {
						for _, quitApproved := range bools {
							states++
							l := newTrayLifecycle(goos)
							l.setTrayActive(trayActive)
							if quitting {
								l.beginQuit()
							}
							got := l.closeDecision(starting, opening, quitApproved)
							if starting || opening || quitApproved || quitting {
								if got != closeAllow {
									t.Fatalf("state (%s,tray=%v,q=%v,s=%v,o=%v,qa=%v): got %v, want closeAllow", goos, trayActive, quitting, starting, opening, quitApproved, got)
								}
							} else if goos == "windows" && trayActive {
								if got != closeHideToTray {
									t.Fatalf("state (%s,tray=%v,q=%v,s=%v,o=%v,qa=%v): got %v, want closeHideToTray", goos, trayActive, quitting, starting, opening, quitApproved, got)
								}
							} else {
								if got != closeRunExitGuard {
									t.Fatalf("state (%s,tray=%v,q=%v,s=%v,o=%v,qa=%v): got %v, want closeRunExitGuard", goos, trayActive, quitting, starting, opening, quitApproved, got)
								}
							}
							if goos != "windows" && got == closeHideToTray {
								t.Fatalf("non-windows %s returned closeHideToTray", goos)
							}
						}
					}
				}
			}
		}
	}
	if states != 96 {
		t.Fatalf("expected 96 states, checked %d", states)
	}

	for iter := range 300 {
		goos := oses[rng.IntN(len(oses))]
		l := newTrayLifecycle(goos)
		quitApproved := false
		for step := range 20 {
			switch rng.IntN(5) {
			case 0:
				l.setTrayActive(rng.IntN(2) == 0)
			case 1:
				l.beginQuit()
			case 2:
				l.cancelQuit()
			case 3:
				quitApproved = true
			case 4:
				starting := rng.IntN(4) == 0
				opening := rng.IntN(4) == 0
				got := l.closeDecision(starting, opening, quitApproved)
				if quitApproved && got != closeAllow {
					t.Fatalf("seed=%d iter=%d step=%d quitApproved dominated failed: got %v", seed, iter, step, got)
				}
				if goos != "windows" && got == closeHideToTray {
					t.Fatalf("seed=%d iter=%d step=%d non-windows hid to tray", seed, iter, step)
				}
			}
		}
	}
}

func TestPropWebView2VersionOrderingAndHealth(t *testing.T) {
	seed, rng := propSeedShell(t, 0x51a03)

	genVer := func() (string, []int) {
		a := 1 + rng.IntN(200)
		b := rng.IntN(50)
		c := rng.IntN(5000)
		d := rng.IntN(300)
		raw := fmt.Sprintf("%d.%d.%d.%d", a, b, c, d)
		parts, ok := parseWebView2Version(raw)
		if !ok {
			t.Fatalf("seed=%d generated invalid version %q", seed, raw)
		}
		return raw, parts
	}

	for iter := range 300 {
		sA, a := genVer()
		sB, b := genVer()
		sC, c := genVer()

		if compareWebView2Versions(a, a) != 0 {
			t.Fatalf("seed=%d iter=%d not reflexive: %v", seed, iter, a)
		}
		ab := compareWebView2Versions(a, b)
		ba := compareWebView2Versions(b, a)
		if ab != -ba {
			t.Fatalf("seed=%d iter=%d not antisymmetric: %v vs %v (%d, %d)", seed, iter, a, b, ab, ba)
		}
		bc := compareWebView2Versions(b, c)
		ac := compareWebView2Versions(a, c)
		if ab <= 0 && bc <= 0 && ac > 0 {
			t.Fatalf("seed=%d iter=%d not transitive: %v <= %v <= %v but ac=%d", seed, iter, a, b, c, ac)
		}

		wantHigher := sA
		if ab < 0 {
			wantHigher = sB
		}
		chIdx := rng.IntN(len(webView2ChannelGUIDs))
		guid := webView2ChannelGUIDs[chIdx]
		clientStateKey := `SOFTWARE\Microsoft\EdgeUpdate\ClientState\` + guid
		clientsKey := `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + guid
		machineDir := filepath.Join("/wv2", "machine", sA)
		userDir := filepath.Join("/wv2", "user", sB)
		gotBothLive := resolveInstalledWebView2Version(
			"",
			"amd64",
			func(machine bool, path, name string) string {
				if path == clientStateKey && name == webView2ClientDir {
					if machine {
						return machineDir
					}
					return userDir
				}
				return ""
			},
			func(dir, arch string) bool {
				return arch == "amd64" && (dir == machineDir || dir == userDir)
			},
		)
		if gotBothLive != wantHigher {
			t.Fatalf("seed=%d iter=%d machine=%s user=%s got %q, want %q", seed, iter, sA, sB, gotBothLive, wantHigher)
		}

		gotSwapped := resolveInstalledWebView2Version(
			"",
			"amd64",
			func(machine bool, path, name string) string {
				if path == clientStateKey && name == webView2ClientDir {
					if machine {
						return userDir
					}
					return machineDir
				}
				return ""
			},
			func(dir, arch string) bool {
				return arch == "amd64" && (dir == machineDir || dir == userDir)
			},
		)
		if gotSwapped != wantHigher {
			t.Fatalf("seed=%d iter=%d swapped machine=%s user=%s got %q, want %q", seed, iter, sB, sA, gotSwapped, wantHigher)
		}

		gotOnlyUserLive := resolveInstalledWebView2Version(
			"",
			"amd64",
			func(machine bool, path, name string) string {
				if path == clientStateKey && name == webView2ClientDir {
					if machine {
						return machineDir
					}
					return userDir
				}
				return ""
			},
			func(dir, arch string) bool {
				return arch == "amd64" && dir == userDir
			},
		)
		if gotOnlyUserLive != sB {
			t.Fatalf("seed=%d iter=%d stale machine=%s live user=%s got %q, want %q", seed, iter, sA, sB, gotOnlyUserLive, sB)
		}

		unversionedMachine := filepath.Join("/wv2", "machine", "current")
		unversionedUser := filepath.Join("/wv2", "user", "current")
		gotTieMachinePrecedence := resolveInstalledWebView2Version(
			"",
			"amd64",
			func(machine bool, path, name string) string {
				if path == clientStateKey && name == webView2ClientDir {
					if machine {
						return unversionedMachine
					}
					return unversionedUser
				}
				if path == clientsKey && name == "pv" {
					if machine {
						return sA
					}
					return sB
				}
				return ""
			},
			func(dir, arch string) bool {
				return arch == "amd64" && (dir == unversionedMachine || dir == unversionedUser)
			},
		)
		if gotTieMachinePrecedence != sA {
			t.Fatalf("seed=%d iter=%d tie machine pv=%s user pv=%s got %q, want machine %q", seed, iter, sA, sB, gotTieMachinePrecedence, sA)
		}

		earlyIdx := rng.IntN(len(webView2ChannelGUIDs) - 1)
		lateIdx := earlyIdx + 1 + rng.IntN(len(webView2ChannelGUIDs)-1-earlyIdx)
		earlyKey := `SOFTWARE\Microsoft\EdgeUpdate\ClientState\` + webView2ChannelGUIDs[earlyIdx]
		lateKey := `SOFTWARE\Microsoft\EdgeUpdate\ClientState\` + webView2ChannelGUIDs[lateIdx]
		earlyDir := filepath.Join("/wv2", "early", sA)
		lateDir := filepath.Join("/wv2", "late", sC)
		channelReg := func(machine bool, path, name string) string {
			if name != webView2ClientDir || !machine {
				return ""
			}
			if path == earlyKey {
				return earlyDir
			}
			if path == lateKey {
				return lateDir
			}
			return ""
		}
		gotEarlyWins := resolveInstalledWebView2Version(
			"",
			"amd64",
			channelReg,
			func(dir, arch string) bool {
				return arch == "amd64" && (dir == earlyDir || dir == lateDir)
			},
		)
		if gotEarlyWins != sA {
			t.Fatalf("seed=%d iter=%d early channel %d (%s) must beat late channel %d (%s), got %q", seed, iter, earlyIdx, sA, lateIdx, sC, gotEarlyWins)
		}
		gotFallbackLate := resolveInstalledWebView2Version(
			"",
			"amd64",
			channelReg,
			func(dir, arch string) bool {
				return arch == "amd64" && dir == lateDir
			},
		)
		if gotFallbackLate != sC {
			t.Fatalf("seed=%d iter=%d stale early channel must fall through to late %s, got %q", seed, iter, sC, gotFallbackLate)
		}

		fixedDir := filepath.Join("/wv2", "Microsoft.WebView2.FixedVersionRuntime."+sC+".x64")
		gotFixedLive := resolveInstalledWebView2Version(
			fixedDir,
			"amd64",
			channelReg,
			func(dir, arch string) bool {
				return arch == "amd64" && (dir == fixedDir || dir == earlyDir)
			},
		)
		if gotFixedLive != sC {
			t.Fatalf("seed=%d iter=%d fixedDir %s got %q, want %q", seed, iter, sC, gotFixedLive, sC)
		}
		gotFixedMissing := resolveInstalledWebView2Version(
			fixedDir,
			"amd64",
			channelReg,
			func(dir, arch string) bool {
				return arch == "amd64" && dir == earlyDir
			},
		)
		if gotFixedMissing != "" {
			t.Fatalf("seed=%d iter=%d missing fixedDir must return empty, got %q", seed, iter, gotFixedMissing)
		}

		winEval := evaluateWebView2Runtime("windows", true, sA)
		wantOutdated := a[0] < webView2RecommendedMajor
		if wantOutdated && winEval.status != webView2HealthOutdated {
			t.Fatalf("seed=%d iter=%d version %s expected outdated, got %s", seed, iter, sA, winEval.status)
		}
		if !wantOutdated && winEval.status != webView2HealthOK {
			t.Fatalf("seed=%d iter=%d version %s expected ok, got %s", seed, iter, sA, winEval.status)
		}
		if evaluateWebView2Runtime("windows", false, sA).status != webView2HealthMissing {
			t.Fatalf("seed=%d iter=%d unavailable windows runtime must be missing", seed, iter)
		}
		if evaluateWebView2Runtime("darwin", false, sA).status != webView2HealthOK {
			t.Fatalf("seed=%d iter=%d non-windows runtime must be ok", seed, iter)
		}
	}
}

func TestPropExternalURLAndPluginLinkSafety(t *testing.T) {
	seed, rng := propSeedShell(t, 0x51a04)

	badSchemes := []string{"javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "ms-msdt:/id", "ftp://example.com", "http://example.com"}
	validOrigins := []string{"https://example.com", "https://api.skykale.cn", "https://docs.github.com"}

	for iter := range 300 {
		origin := validOrigins[rng.IntN(len(validOrigins))]
		secretQuery := fmt.Sprintf("?token=secret_%d#frag_%d", rng.IntN(10000), rng.IntN(10000))

		var adversarial string
		switch rng.IntN(7) {
		case 0:
			adversarial = badSchemes[rng.IntN(len(badSchemes))]
		case 1:
			adversarial = "https://user:pass@example.com/auth"
		case 2:
			adversarial = origin + ".evil.com/path"
		case 3:
			adversarial = origin + ":8443/path"
		case 4:
			adversarial = origin + `/\evil`
		case 5:
			adversarial = origin + "/" + strings.Repeat("a", 4100)
		case 6:
			adversarial = origin + "/path\r\ninjected"
		}

		prompted := false
		opened := false
		ok := openPluginLink(
			"demo-plugin",
			origin,
			adversarial,
			func(mygo.MessageOptions) (mygo.MessageResult, error) {
				prompted = true
				return mygo.MessageResult{Button: 1}, nil
			},
			func(string) error {
				opened = true
				return nil
			},
		)
		if ok || prompted || opened {
			t.Fatalf("seed=%d iter=%d adversarial URL %q was not rejected before prompt (ok=%v prompted=%v opened=%v)", seed, iter, adversarial, ok, prompted, opened)
		}

		validRaw := origin + "/page/" + strconv.Itoa(iter) + secretQuery
		approved := rng.IntN(2) == 0
		var seenDetail string
		openedURL := ""
		res := openPluginLink(
			"demo-plugin",
			origin,
			validRaw,
			func(opts mygo.MessageOptions) (mygo.MessageResult, error) {
				seenDetail = opts.Detail
				if approved {
					return mygo.MessageResult{Button: 1}, nil
				}
				return mygo.MessageResult{Button: 0}, nil
			},
			func(u string) error {
				openedURL = u
				return nil
			},
		)
		if res != approved {
			t.Fatalf("seed=%d iter=%d consent mismatch: approved=%v res=%v", seed, iter, approved, res)
		}
		if strings.Contains(seenDetail, "secret_") || strings.Contains(seenDetail, "frag_") {
			t.Fatalf("seed=%d iter=%d dialog detail leaked query/fragment: %q", seed, iter, seenDetail)
		}
		if approved && openedURL != validRaw {
			t.Fatalf("seed=%d iter=%d expected openedURL=%q got %q", seed, iter, validRaw, openedURL)
		}
		if !approved && openedURL != "" {
			t.Fatalf("seed=%d iter=%d denied prompt still opened %q", seed, iter, openedURL)
		}

		badExt := badSchemes[rng.IntN(len(badSchemes)-1)]
		if err := externalURL(badExt); err == nil {
			t.Fatalf("seed=%d iter=%d externalURL accepted forbidden scheme %q", seed, iter, badExt)
		}
	}
}
