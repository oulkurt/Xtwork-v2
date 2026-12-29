package main

import (
	"errors"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

func TestPluginExternalRequiresApprovedHttpsOriginAndNativeConsent(t *testing.T) {
	const origin = "https://login.example.com"
	const target = origin + "/qr?state=private-state#wechat_redirect"
	var prompts, opens int
	approve := false
	dialog := func(options mygo.MessageOptions) (mygo.MessageResult, error) {
		prompts++
		if !strings.Contains(options.Message, "my-auth") || !strings.Contains(options.Detail, origin) || strings.Contains(options.Detail, "private-state") || options.DefaultButton != 0 || options.CancelButton != 0 {
			t.Fatalf("unsafe prompt: %+v", options)
		}
		if approve {
			return mygo.MessageResult{Button: 1}, nil
		}
		return mygo.MessageResult{Button: 0}, nil
	}
	open := func(raw string) error {
		opens++
		if raw != target {
			t.Fatalf("wrong url: %q", raw)
		}
		return nil
	}
	for _, raw := range []string{"http://login.example.com", "mailto:a@example.com", "file:///tmp/qr", "javascript:alert(1)", origin + ".evil.org", origin + ":8443", origin + "@evil.org/", origin + "\\@evil.org", origin + "/\n", "https://user@login.example.com/"} {
		if openPluginLink("my-auth", origin, raw, dialog, open) {
			t.Fatalf("accepted %q", raw)
		}
	}
	if prompts != 0 || opens != 0 {
		t.Fatalf("invalid URL reached desktop")
	}
	if openPluginLink("my-auth", origin, target, dialog, open) || opens != 0 || prompts != 1 {
		t.Fatal("ignored cancel")
	}
	if openPluginLink("my-auth", origin, target, func(mygo.MessageOptions) (mygo.MessageResult, error) {
		return mygo.MessageResult{Button: 1}, errors.New("dialog failed")
	}, open) || opens != 0 {
		t.Fatal("ignored dialog error")
	}
	approve = true
	if !openPluginLink("my-auth", origin, target, dialog, open) || opens != 1 || prompts != 2 {
		t.Fatal("approved URL was not opened exactly once")
	}
}
