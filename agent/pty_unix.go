//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"

	"github.com/creack/pty"
)

type PTYSession struct {
	mu     sync.Mutex
	cmd    *exec.Cmd
	ptmx   *os.File
	closed bool
}

func StartPTY(cols, rows int, shell string) (*PTYSession, error) {
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 32
	}
	if shell == "" {
		shell = os.Getenv("SHELL")
	}
	if shell == "" {
		for _, candidate := range []string{"/bin/zsh", "/bin/bash", "/bin/sh"} {
			if _, err := os.Stat(candidate); err == nil {
				shell = candidate
				break
			}
		}
	}
	if shell == "" {
		shell = "/bin/sh"
	}

	// Note: pty.StartWithSize sets SysProcAttr{Setsid: true, Setctty: true}, which places the shell
	// in its own new session and process group (pgid == pid). Combining Setpgid: true with Setsid: true
	// fails with EPERM on Linux/Darwin, so we rely on Setsid and kill the -pid process group on Close().
	cmd := exec.Command(shell, "-l")
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{
		Rows: uint16(rows),
		Cols: uint16(cols),
	})
	if err != nil {
		// Retry without -l if shell rejects login flag
		cmd = exec.Command(shell)
		cmd.Env = append(os.Environ(), "TERM=xterm-256color")
		ptmx, err = pty.StartWithSize(cmd, &pty.Winsize{
			Rows: uint16(rows),
			Cols: uint16(cols),
		})
		if err != nil {
			return nil, fmt.Errorf("start pty (%s): %w", shell, err)
		}
	}
	return &PTYSession{cmd: cmd, ptmx: ptmx}, nil
}

func (p *PTYSession) Read(buf []byte) (int, error) {
	return p.ptmx.Read(buf)
}

func (p *PTYSession) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return 0, fmt.Errorf("pty closed")
	}
	return p.ptmx.Write(data)
}

func (p *PTYSession) Resize(cols, rows int) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || cols <= 0 || rows <= 0 {
		return nil
	}
	return pty.Setsize(p.ptmx, &pty.Winsize{
		Rows: uint16(rows),
		Cols: uint16(cols),
	})
}

func (p *PTYSession) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	p.closed = true
	if p.cmd != nil && p.cmd.Process != nil {
		pid := p.cmd.Process.Pid
		if pid > 0 {
			_ = syscall.Kill(-pid, syscall.SIGHUP)
			_ = syscall.Kill(-pid, syscall.SIGKILL)
		}
		_ = p.cmd.Process.Kill()
	}
	err := p.ptmx.Close()
	if p.cmd != nil {
		go func() { _ = p.cmd.Wait() }()
	}
	return err
}
