package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

const (
	bootProtocolScheme  = "xtwork-boot"
	bootProtocolBaseURL = "xtwork-boot://localhost/"
)

func (d *Desktop) registerBootProtocol() {
	if d.clientDir == "" || mygo.Protocol.IsHandled(bootProtocolScheme) {
		if mygo.Protocol.IsHandled(bootProtocolScheme) {
			d.bootProtocolReady.Store(true)
		}
		return
	}
	err := mygo.Protocol.HandleFunc(bootProtocolScheme, func(w http.ResponseWriter, r *http.Request) {
		var fileName, contentType string
		switch r.URL.Path {
		case "/xtwork-startup.webp":
			fileName = "xtwork-startup.webp"
			contentType = "image/webp"
		case "/xtwork-startup.mp4":
			fileName = "xtwork-startup.mp4"
			contentType = "video/mp4"
		default:
			http.NotFound(w, r)
			return
		}
		data, readErr := os.ReadFile(filepath.Join(d.clientDir, fileName))
		if readErr != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	})
	if err == nil {
		d.bootProtocolReady.Store(true)
	}
}

func (d *Desktop) awaitBackend(ctx context.Context, bridge *eventKitBridge) {
	select {
	case <-ctx.Done():
		return
	case err := <-d.server.ready:
		mygo.RunOnMain(func() {
			if ctx.Err() != nil {
				return
			}
			win := d.currentWindow()
			if err != nil {
				detail := fmt.Sprintf("%v (log: %s)", err, backendLogPath(d.dataDir))
				log.Print(detail)
				if win != nil {
					win.Hide()
				}
				result, failure := mygo.Dialog.Message(mygo.MessageOptions{
					Type: mygo.MessageError, Title: d.brand.DisplayName, Message: "本地服务启动失败", Detail: detail,
					Buttons: []string{"重试", "退出"}, CancelButton: 1,
				})
				if failure == nil && result.Button == 0 && ctx.Err() == nil {
					mygo.App.Relaunch()
				} else {
					mygo.App.Quit()
				}
				return
			}
			d.starting = false
			if win != nil {
				win.Page().LoadURL(d.server.origin + "/")
			}
			bridge.attachBackend(d.server)
			go d.startNotificationSubscriber(ctx)
		})
	}
}

type startupHint struct {
	Returning bool              `json:"returning"`
	Theme     map[string]string `json:"theme"`
	StartedAt int64             `json:"startedAt"`
}

func (d *Desktop) startupHint() startupHint {
	var hint startupHint
	if raw, err := d.ReadClientState("startup"); err == nil && raw != nil {
		if json.Unmarshal([]byte(*raw), &hint) != nil {
			hint = startupHint{}
		}
	}
	hint.StartedAt = time.Now().UnixMilli()
	return hint
}

func startupDocument(dir string, hint startupHint) string {
	return startupDocumentWithProtocol(dir, hint, false)
}

func startupDocumentWithProtocol(dir string, hint startupHint, useProtocol bool) string {
	template, err := os.ReadFile(filepath.Join(dir, "xtwork-startup.html"))
	if err != nil {
		return ""
	}
	state, _ := json.Marshal(hint)
	if !hint.Returning || useProtocol {
		return strings.Replace(string(template), "__XTWORK_STARTUP__", string(state), 1)
	}
	asset := func(name, mime string) string {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return ""
		}
		return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)
	}
	return strings.NewReplacer(
		"__XTWORK_STARTUP__", string(state),
		"/xtwork-startup.webp", asset("xtwork-startup.webp", "image/webp"),
		"/xtwork-startup.mp4", asset("xtwork-startup.mp4", "video/mp4"),
	).Replace(string(template))
}
