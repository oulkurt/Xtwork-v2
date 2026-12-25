//go:build windows

package main

import (
	_ "embed"
	"log"

	"github.com/egoist/mygo"
)

//go:embed tray_icon_windows.png
var windowsTrayIconPNG []byte

type systemTrayHandle struct {
	tray *mygo.Tray
}

func setupSystemTray(desktop *Desktop, brand branding) *systemTrayHandle {
	tooltip := brand.DisplayName
	if tooltip == "" {
		tooltip = brand.Name
	}
	tray, err := mygo.NewTray(mygo.TrayOptions{
		ID:             "main",
		Icon:           windowsTrayIconPNG,
		IconIsTemplate: false,
		ToolTip:        tooltip,
	})
	if err != nil {
		log.Printf("windows tray init failed, falling back to direct window close: %v", err)
		desktop.trayLifecycle.setTrayActive(false)
		return nil
	}
	desktop.trayLifecycle.setTrayActive(true)
	tray.OnClick(func() {
		desktop.RevealWindow()
	})
	tray.OnRightClick(func() {
		menuName := brand.Name
		if menuName == "" {
			menuName = brand.DisplayName
		}
		labels := resolveTrayMenuLabels(menuName, mygo.App.PreferredLanguages())
		menu := mygo.NewMenu([]*mygo.MenuItem{
			{
				ID:    "tray-show",
				Label: labels.show,
				Click: func(*mygo.MenuItem, *mygo.Window) {
					desktop.RevealWindow()
				},
			},
			mygo.Separator(),
			{
				ID:    "tray-quit",
				Label: labels.quit,
				Click: func(*mygo.MenuItem, *mygo.Window) {
					mygo.App.Quit()
				},
			},
		})
		tray.SetMenu(menu)
		tray.PopUpMenu()
		tray.SetMenu(nil)
	})
	return &systemTrayHandle{tray: tray}
}

func (h *systemTrayHandle) destroy() {
	if h == nil || h.tray == nil {
		return
	}
	h.tray.Destroy()
	h.tray = nil
}
