package main

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"testing"

	"github.com/egoist/mygo/audio"
	"github.com/egoist/mygo/plugins/permissionflow"
)

func TestSynthesizeVoiceEarconWav(t *testing.T) {
	cases := []struct {
		kind        string
		wantSamples int
	}{
		{kind: voiceEarconStartKind, wantSamples: voiceEarconSampleRate * 65 / 1000},
		{kind: voiceEarconStopKind, wantSamples: voiceEarconSampleRate * 75 / 1000},
	}
	for _, tc := range cases {
		wav, err := synthesizeVoiceEarconWav(tc.kind)
		if err != nil {
			t.Fatalf("synthesize %s: %v", tc.kind, err)
		}
		if got := string(wav[0:4]); got != "RIFF" {
			t.Fatalf("%s header = %q, want RIFF", tc.kind, got)
		}
		if got := string(wav[8:12]); got != "WAVE" {
			t.Fatalf("%s format = %q, want WAVE", tc.kind, got)
		}
		if got := binary.LittleEndian.Uint32(wav[24:28]); got != voiceEarconSampleRate {
			t.Fatalf("%s sampleRate = %d, want %d", tc.kind, got, voiceEarconSampleRate)
		}
		wantBytes := tc.wantSamples * 2
		if got := int(binary.LittleEndian.Uint32(wav[40:44])); got != wantBytes {
			t.Fatalf("%s dataBytes = %d, want %d", tc.kind, got, wantBytes)
		}
		if len(wav) != 44+wantBytes {
			t.Fatalf("%s len = %d, want %d", tc.kind, len(wav), 44+wantBytes)
		}
		maxAbs := 0.0
		for i := 44; i+1 < len(wav); i += 2 {
			sample := float64(int16(binary.LittleEndian.Uint16(wav[i:i+2]))) / 32767.0
			if abs := math.Abs(sample); abs > maxAbs {
				maxAbs = abs
			}
		}
		if maxAbs < 0.05 || maxAbs > 0.35 {
			t.Fatalf("%s peak = %f, expected between 0.05 and 0.35", tc.kind, maxAbs)
		}
		if _, err := audio.DecodeSound(wav); err != nil {
			t.Fatalf("DecodeSound(%s): %v", tc.kind, err)
		}
	}
	if _, err := synthesizeVoiceEarconWav("invalid"); err == nil {
		t.Fatal("expected error for unknown earcon kind")
	}
}

func TestDesktopVoiceBridgeHooks(t *testing.T) {
	var mutedStates []bool
	var playedKinds []string
	var openedPanes []string
	desktop := &Desktop{
		voiceMuteSet: func(muted bool) {
			mutedStates = append(mutedStates, muted)
		},
		voiceEarconPlay: func(kind string) error {
			playedKinds = append(playedKinds, kind)
			return nil
		},
		micPermCheck: func() string {
			return "denied"
		},
		micPermRequest: func(context.Context) string {
			return "granted"
		},
		openSysSettings: func(pane string) bool {
			openedPanes = append(openedPanes, pane)
			return true
		},
	}

	if !desktop.SetVoiceAudioMuted(true) || !desktop.SetVoiceAudioMuted(false) {
		t.Fatal("expected SetVoiceAudioMuted to succeed with hook")
	}
	if len(mutedStates) != 2 || !mutedStates[0] || mutedStates[1] {
		t.Fatalf("mutedStates = %v, want [true false]", mutedStates)
	}

	if !desktop.PlayVoiceEarcon("start") || !desktop.PlayVoiceEarcon("stop") {
		t.Fatal("expected start/stop earcons to succeed")
	}
	if desktop.PlayVoiceEarcon("evil") {
		t.Fatal("expected unknown earcon kind to be rejected")
	}
	if len(playedKinds) != 2 || playedKinds[0] != "start" || playedKinds[1] != "stop" {
		t.Fatalf("playedKinds = %v, want [start stop]", playedKinds)
	}

	if got := desktop.GetMicrophonePermissionStatus(); got != "denied" {
		t.Fatalf("GetMicrophonePermissionStatus() = %q, want denied", got)
	}
	if desktop.CheckSystemPermission("microphone") {
		t.Fatal("expected CheckSystemPermission(microphone) to be false when denied")
	}
	if got := desktop.RequestMicrophonePermission(context.Background()); got != "granted" {
		t.Fatalf("RequestMicrophonePermission() = %q, want granted", got)
	}

	if !desktop.OpenSystemSettings("microphone") {
		t.Fatal("expected OpenSystemSettings(microphone) to succeed")
	}
	if desktop.OpenSystemSettings("arbitrary-pane") {
		t.Fatal("expected unknown settings pane to be rejected")
	}
	if len(openedPanes) != 1 || openedPanes[0] != "microphone" {
		t.Fatalf("openedPanes = %v, want [microphone]", openedPanes)
	}
}

func TestFormatPermissionStatus(t *testing.T) {
	if got := formatPermissionStatus(permissionflow.Unknown, errors.ErrUnsupported); got != "granted" {
		t.Fatalf("ErrUnsupported = %q, want granted", got)
	}
	if got := formatPermissionStatus(permissionflow.Granted, nil); got != "granted" {
		t.Fatalf("Granted = %q, want granted", got)
	}
	if got := formatPermissionStatus(permissionflow.Denied, nil); got != "denied" {
		t.Fatalf("Denied = %q, want denied", got)
	}
	if got := formatPermissionStatus(permissionflow.NotDetermined, nil); got != "not-determined" {
		t.Fatalf("NotDetermined = %q, want not-determined", got)
	}
	if got := formatPermissionStatus(permissionflow.Unknown, errors.New("boom")); got != "unknown" {
		t.Fatalf("error = %q, want unknown", got)
	}
}
