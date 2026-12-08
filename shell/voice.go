package main

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"sync"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/audio"
	"github.com/egoist/mygo/plugins/permissionflow"
)

const (
	voiceEarconSampleRate = 44100
	voiceEarconStartKind  = "start"
	voiceEarconStopKind   = "stop"
)

type voiceEarconBank struct {
	once  sync.Once
	start *audio.Sound
	stop  *audio.Sound
	err   error
}

var defaultVoiceEarcons voiceEarconBank

func synthesizeVoiceEarconWav(kind string) ([]byte, error) {
	var durationMs int
	var startHz float64
	var endHz float64
	var peak float64
	switch kind {
	case voiceEarconStartKind:
		durationMs = 65
		startHz = 620
		endHz = 880
		peak = 0.22
	case voiceEarconStopKind:
		durationMs = 75
		startHz = 760
		endHz = 520
		peak = 0.20
	default:
		return nil, errors.New("unknown voice earcon kind")
	}

	numSamples := voiceEarconSampleRate * durationMs / 1000
	attackSamples := voiceEarconSampleRate * 6 / 1000
	dataBytes := numSamples * 2
	buf := make([]byte, 44+dataBytes)

	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(36+dataBytes))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1)
	binary.LittleEndian.PutUint16(buf[22:24], 1)
	binary.LittleEndian.PutUint32(buf[24:28], voiceEarconSampleRate)
	binary.LittleEndian.PutUint32(buf[28:32], voiceEarconSampleRate*2)
	binary.LittleEndian.PutUint16(buf[32:34], 2)
	binary.LittleEndian.PutUint16(buf[34:36], 16)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], uint32(dataBytes))

	phase := 0.0
	for i := 0; i < numSamples; i++ {
		progress := float64(i) / float64(numSamples)
		freq := startHz + (endHz-startHz)*progress
		phase += 2.0 * math.Pi * freq / float64(voiceEarconSampleRate)

		envelope := math.Exp(-3.4 * progress)
		if i < attackSamples {
			envelope *= 0.5 - 0.5*math.Cos(math.Pi*float64(i)/float64(attackSamples))
		}
		tailStart := numSamples - attackSamples
		if i > tailStart {
			rem := float64(numSamples-i) / float64(attackSamples)
			envelope *= 0.5 - 0.5*math.Cos(math.Pi*rem)
		}

		sample := (0.82*math.Sin(phase) + 0.18*math.Sin(2.0*phase)) * envelope * peak
		if sample > 1.0 {
			sample = 1.0
		} else if sample < -1.0 {
			sample = -1.0
		}
		pcm := int16(math.Round(sample * 32767.0))
		binary.LittleEndian.PutUint16(buf[44+i*2:46+i*2], uint16(pcm))
	}

	return buf, nil
}

func (b *voiceEarconBank) soundFor(kind string) (*audio.Sound, error) {
	b.once.Do(func() {
		startWav, err := synthesizeVoiceEarconWav(voiceEarconStartKind)
		if err != nil {
			b.err = err
			return
		}
		stopWav, err := synthesizeVoiceEarconWav(voiceEarconStopKind)
		if err != nil {
			b.err = err
			return
		}
		startSound, err := audio.DecodeSound(startWav)
		if err != nil {
			b.err = err
			return
		}
		stopSound, err := audio.DecodeSound(stopWav)
		if err != nil {
			b.err = err
			return
		}
		b.start = startSound
		b.stop = stopSound
	})
	if b.err != nil {
		return nil, b.err
	}
	switch kind {
	case voiceEarconStartKind:
		return b.start, nil
	case voiceEarconStopKind:
		return b.stop, nil
	default:
		return nil, errors.New("unknown voice earcon kind")
	}
}

func systemPermissionForPane(pane string) (permissionflow.Permission, bool) {
	switch pane {
	case "microphone":
		return permissionflow.Microphone, true
	case "full-disk-access":
		return permissionflow.FullDiskAccess, true
	default:
		return "", false
	}
}

func formatPermissionStatus(status permissionflow.Status, err error) string {
	if errors.Is(err, errors.ErrUnsupported) {
		return "granted"
	}
	if err != nil {
		return "unknown"
	}
	switch status {
	case permissionflow.Granted:
		return "granted"
	case permissionflow.Denied:
		return "denied"
	case permissionflow.NotDetermined:
		return "not-determined"
	default:
		return "unknown"
	}
}

func (d *Desktop) SetVoiceAudioMuted(muted bool) bool {
	if d.voiceMuteSet != nil {
		d.voiceMuteSet(muted)
		return true
	}
	win := d.currentWindow()
	if win == nil {
		return false
	}
	win.Page().SetAudioMuted(muted)
	return true
}

func (d *Desktop) PlayVoiceEarcon(kind string) bool {
	if kind != voiceEarconStartKind && kind != voiceEarconStopKind {
		return false
	}
	if d.voiceEarconPlay != nil {
		return d.voiceEarconPlay(kind) == nil
	}
	if !mygo.App.IsReady() {
		return false
	}
	sound, err := defaultVoiceEarcons.soundFor(kind)
	if err != nil || sound == nil {
		return false
	}
	return sound.Play() == nil
}

func (d *Desktop) GetMicrophonePermissionStatus() string {
	if d.micPermCheck != nil {
		return d.micPermCheck()
	}
	status, err := permissionflow.Check(permissionflow.Microphone)
	return formatPermissionStatus(status, err)
}

func (d *Desktop) RequestMicrophonePermission(ctx context.Context) string {
	if d.micPermRequest != nil {
		return d.micPermRequest(ctx)
	}
	status, err := permissionflow.Request(ctx, permissionflow.Microphone)
	return formatPermissionStatus(status, err)
}

func (d *Desktop) CheckSystemPermission(pane string) bool {
	if pane == "microphone" {
		return d.GetMicrophonePermissionStatus() == "granted"
	}
	perm, ok := systemPermissionForPane(pane)
	if !ok {
		return false
	}
	return permissionflow.Allowed(perm)
}

func (d *Desktop) OpenSystemSettings(pane string) bool {
	perm, ok := systemPermissionForPane(pane)
	if !ok {
		return false
	}
	if d.openSysSettings != nil {
		return d.openSysSettings(pane)
	}
	if !mygo.App.IsReady() {
		return false
	}
	return permissionflow.OpenSettings(perm) == nil
}
