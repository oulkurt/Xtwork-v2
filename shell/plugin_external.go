package main

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/egoist/mygo"
)

var pluginLinkOrigin = regexp.MustCompile(`^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$`)
var pluginLinkID = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)

func openPluginLink(pluginID, origin, raw string, confirm func(mygo.MessageOptions) (mygo.MessageResult, error), open func(string) error) bool {
	if len(pluginID) < 2 || len(pluginID) > 32 || !pluginLinkID.MatchString(pluginID) || len(origin) > 261 || !pluginLinkOrigin.MatchString(origin) || len(raw) > 4096 || strings.ContainsAny(raw, "\\\r\n\t ") {
		return false
	}
	target, err := url.Parse(raw)
	if err != nil || target.User != nil || target.Scheme+"://"+target.Host != origin || !strings.HasPrefix(raw, origin) {
		return false
	}
	result, err := confirm(mygo.MessageOptions{
		Type:          mygo.MessageQuestion,
		Message:       "允许插件「" + pluginID + "」打开系统浏览器？",
		Detail:        "将访问 " + origin + "。请确认你信任此网站。",
		Buttons:       []string{"取消", "打开浏览器"},
		DefaultButton: 0, CancelButton: 0,
	})
	return err == nil && result.Button == 1 && open(raw) == nil
}

func (d *Desktop) OpenPluginExternal(pluginID, origin, raw string) bool {
	return openPluginLink(pluginID, origin, raw, func(opts mygo.MessageOptions) (mygo.MessageResult, error) {
		opts.Parent = d.currentWindow()
		opts.Title = d.brand.DisplayName
		return mygo.Dialog.Message(opts)
	}, mygo.Shell.OpenExternal)
}
