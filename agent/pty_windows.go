//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"sync"

	"github.com/UserExistsError/conpty"
)

type PTYSession struct {
	mu     sync.Mutex
	cpty   *conpty.ConPty
	closed bool
}

func StartPTY(cols, rows int, shell string) (*PTYSession, error) {
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 32
	}
	cmdLine := shell
	if cmdLine == "" {
		if _, err := exec.LookPath("powershell.exe"); err == nil {
			cmdLine = "powershell.exe -NoLogo"
		} else {
			cmdLine = "cmd.exe"
		}
	}

	cpty, err := conpty.Start(cmdLine, conpty.ConPtyDimensions(cols, rows))
	if err != nil {
		return nil, fmt.Errorf("start conpty (%s): %w", cmdLine, err)
	}
	return &PTYSession{cpty: cpty}, nil
}

func (p *PTYSession) Read(buf []byte) (int, error) {
	return p.cpty.Read(buf)
}

func (p *PTYSession) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return 0, fmt.Errorf("pty closed")
	}
	return p.cpty.Write(data)
}

func (p *PTYSession) Resize(cols, rows int) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || cols <= 0 || rows <= 0 {
		return nil
	}
	return p.cpty.Resize(cols, rows)
}

func (p *PTYSession) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	p.closed = true
	return p.cpty.Close()
}
