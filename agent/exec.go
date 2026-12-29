package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

const maxExecOutputBytes = 128 * 1024 // 128 KB cap per stream

type ExecCmdPayload struct {
	Cmd        string `json:"cmd"`
	Shell      string `json:"shell,omitempty"`
	Cwd        string `json:"cwd,omitempty"`
	TimeoutSec int    `json:"timeout_sec,omitempty"`
}

type ExecResultPayload struct {
	OK         bool   `json:"ok"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	ExitCode   int    `json:"exit_code"`
	DurationMS int64  `json:"duration_ms"`
	Error      string `json:"error,omitempty"`
}

func HandleExecCmd(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	reply := func(res ExecResultPayload) {
		sendSig(SignalMessage{
			Type:    "exec_result",
			ReqID:   reqID,
			Payload: mustJSON(res),
		})
	}

	var req ExecCmdPayload
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		reply(ExecResultPayload{
			OK:       false,
			ExitCode: -1,
			Error:    "invalid exec_cmd payload: " + err.Error(),
		})
		return
	}

	cmdText := strings.TrimSpace(req.Cmd)
	if cmdText == "" {
		reply(ExecResultPayload{
			OK:       false,
			ExitCode: -1,
			Error:    "empty command",
		})
		return
	}

	timeoutSec := req.TimeoutSec
	if timeoutSec == 0 {
		timeoutSec = 20
	} else if timeoutSec < 1 {
		timeoutSec = 1
	} else if timeoutSec > 60 {
		timeoutSec = 60
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSec)*time.Second)
	defer cancel()

	cmd := buildExecCommand(ctx, req.Shell, cmdText)
	setHiddenProcAttr(cmd)
	if cwd := strings.TrimSpace(req.Cwd); cwd != "" {
		cmd.Dir = cwd
	}

	stdoutBuf := &cappedBuffer{max: maxExecOutputBytes}
	stderrBuf := &cappedBuffer{max: maxExecOutputBytes}
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	start := time.Now()
	err := cmd.Run()
	durMS := time.Since(start).Milliseconds()

	res := ExecResultPayload{
		Stdout:     stdoutBuf.String(),
		Stderr:     stderrBuf.String(),
		DurationMS: durMS,
	}

	if err == nil {
		res.OK = true
		res.ExitCode = 0
	} else if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		res.OK = false
		res.ExitCode = -1
		res.Error = fmt.Sprintf("command timed out after %ds", timeoutSec)
	} else {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.OK = false
			res.ExitCode = exitErr.ExitCode()
		} else {
			res.OK = false
			res.ExitCode = -1
			res.Error = err.Error()
		}
	}

	reply(res)
}

func buildExecCommand(ctx context.Context, shell, cmdText string) *exec.Cmd {
	sh := strings.ToLower(strings.TrimSpace(shell))
	if runtime.GOOS == "windows" {
		switch sh {
		case "cmd", "cmd.exe":
			return exec.CommandContext(ctx, "cmd.exe", "/C", cmdText)
		case "pwsh", "pwsh.exe":
			if p, err := exec.LookPath("pwsh"); err == nil {
				return exec.CommandContext(ctx, p, "-NoProfile", "-NonInteractive", "-Command", cmdText)
			}
		}
		return exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", cmdText)
	}

	switch sh {
	case "sh", "/bin/sh":
		return exec.CommandContext(ctx, "/bin/sh", "-c", cmdText)
	case "zsh", "/bin/zsh":
		if _, err := os.Stat("/bin/zsh"); err == nil {
			return exec.CommandContext(ctx, "/bin/zsh", "-lc", cmdText)
		}
	}
	if _, err := os.Stat("/bin/bash"); err == nil {
		return exec.CommandContext(ctx, "/bin/bash", "-lc", cmdText)
	}
	return exec.CommandContext(ctx, "/bin/sh", "-c", cmdText)
}
