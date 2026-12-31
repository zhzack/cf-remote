import React, { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { RotateCcw, Lock, Terminal, KeyRound } from 'lucide-react';
import { RemoteRTCClient } from '../lib/rtcClient';
import { fetchApi } from '../api';

interface Props {
  client: RemoteRTCClient | null;
  connected: boolean;
  deviceId?: string;
  defaultSSHMode?: boolean;
  defaultSSHPort?: number;
  onRegisterWriter: (writer: (data: Uint8Array) => void) => void;
}

export const RemoteTerminal: React.FC<Props> = ({
  client,
  connected,
  deviceId,
  defaultSSHMode = false,
  defaultSSHPort = 22,
  onRegisterWriter,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  const [authMode, setAuthMode] = useState<'native' | 'ssh'>(defaultSSHMode ? 'ssh' : 'native');
  const [sshConnected, setSshConnected] = useState(false);
  const [sshUser, setSshUser] = useState('root');
  const [sshPass, setSshPass] = useState('');
  const [sshKey, setSshKey] = useState('');
  const [sshPort, setSshPort] = useState(defaultSSHPort || 22);
  const [useKeyAuth, setUseKeyAuth] = useState(false);
  const [saveToCloud, setSaveToCloud] = useState(true);
  const [savedCloudSsh, setSavedCloudSsh] = useState<{
    username?: string;
    password?: string;
    private_key?: string;
    port?: number;
  } | null>(null);
  const autoSshTriedRef = useRef(false);

  // Load encrypted SSH credentials from user's Cloudflare D1 database
  useEffect(() => {
    if (!deviceId) return;
    fetchApi<{ ssh?: { username?: string; password?: string; private_key?: string; port?: number } | null }>(
      `/api/devices/${deviceId}/credentials`
    )
      .then((res) => {
        if (res?.ssh) {
          setSavedCloudSsh(res.ssh);
          if (res.ssh.username) setSshUser(res.ssh.username);
          if (res.ssh.password) setSshPass(res.ssh.password);
          if (res.ssh.private_key) {
            setSshKey(res.ssh.private_key);
            setUseKeyAuth(true);
          }
          if (res.ssh.port) setSshPort(res.ssh.port);
        }
      })
      .catch(() => {});
  }, [deviceId]);

  useEffect(() => {
    if (!containerRef.current) return;
    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: {
        background: '#080c14',
        foreground: '#e2e8f0',
        cursor: '#38bdf8',
        selectionBackground: 'rgba(56, 189, 248, 0.3)',
      },
      scrollback: 3000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    if (!defaultSSHMode) {
      term.writeln('\x1b[36m[cf-remote]\x1b[0m 正在等待远程终端通道就绪...');
    }

    const disposable = term.onData((data) => {
      client?.sendTerminalInput(data);
    });

    const onResize = () => {
      try {
        fitAddon.fit();
        client?.resizeTerminal(term.cols, term.rows);
      } catch {}
    };

    const ro = new ResizeObserver(() => onResize());
    ro.observe(containerRef.current);

    onRegisterWriter((bytes) => {
      term.write(bytes);
    });

    return () => {
      disposable.dispose();
      ro.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [client]);

  useEffect(() => {
    if (connected && client && termRef.current && fitRef.current && authMode === 'native') {
      fitRef.current.fit();
      client.openTerminal(termRef.current.cols || 120, termRef.current.rows || 32);
    }
  }, [connected, client, authMode]);

  // Auto-login SSH when encrypted credentials are saved in Cloudflare D1
  useEffect(() => {
    if (
      connected &&
      client &&
      termRef.current &&
      fitRef.current &&
      authMode === 'ssh' &&
      !sshConnected &&
      !autoSshTriedRef.current &&
      savedCloudSsh?.username &&
      (savedCloudSsh?.password || savedCloudSsh?.private_key)
    ) {
      autoSshTriedRef.current = true;
      const port = savedCloudSsh.port || defaultSSHPort || 22;
      fitRef.current.fit();
      termRef.current.clear();
      termRef.current.writeln(`\x1b[36m[SSH]\x1b[0m 使用云端保存的凭据自动登录 ${savedCloudSsh.username}@127.0.0.1:${port} ...`);
      client.openSSHTerminal({
        host: '127.0.0.1',
        port,
        user: savedCloudSsh.username,
        password: savedCloudSsh.private_key ? '' : savedCloudSsh.password || '',
        private_key: savedCloudSsh.private_key || '',
        cols: termRef.current.cols || 120,
        rows: termRef.current.rows || 32,
      });
      setSshConnected(true);
      setTimeout(() => {
        fitRef.current?.fit();
        termRef.current?.focus();
      }, 80);
    }
  }, [connected, client, authMode, sshConnected, savedCloudSsh, defaultSSHPort]);

  const handleSSHLogin = (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || !termRef.current || !fitRef.current) return;
    if (saveToCloud && deviceId) {
      const payload = {
        username: sshUser.trim(),
        password: useKeyAuth ? '' : sshPass,
        private_key: useKeyAuth ? sshKey : '',
        port: sshPort,
      };
      setSavedCloudSsh(payload);
      fetchApi(`/api/devices/${deviceId}/credentials`, {
        method: 'PUT',
        body: JSON.stringify({ ssh: payload }),
      }).catch(() => {});
    }
    fitRef.current.fit();
    termRef.current.clear();
    termRef.current.writeln(`\x1b[36m[SSH]\x1b[0m 正在登录目标本机 ${sshUser}@127.0.0.1:${sshPort} ...`);
    client.openSSHTerminal({
      host: '127.0.0.1',
      port: sshPort,
      user: sshUser.trim(),
      password: useKeyAuth ? '' : sshPass,
      private_key: useKeyAuth ? sshKey : '',
      cols: termRef.current.cols || 120,
      rows: termRef.current.rows || 32,
    });
    setSshConnected(true);
    setTimeout(() => {
      fitRef.current?.fit();
      termRef.current?.focus();
    }, 80);
  };

  const sendSpecial = (seq: string) => {
    client?.sendTerminalInput(seq);
    termRef.current?.focus();
  };

  const reopenShell = () => {
    if (!client || !termRef.current) return;
    if (authMode === 'ssh') {
      setSshConnected(false);
      return;
    }
    termRef.current.writeln('\r\n\x1b[33m[重新启动远程 Shell...]\x1b[0m');
    client.openTerminal(termRef.current.cols || 120, termRef.current.rows || 32);
    termRef.current.focus();
  };

  return (
    <div className="flex flex-col w-full h-full min-w-0 min-h-0 overflow-hidden bg-background relative">
      {/* Terminal mode switcher & mobile shortcut bar */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-800 bg-card overflow-x-auto">
        <div className="flex items-center gap-2 shrink-0">
          <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800 text-[11px]">
            <button
              onClick={() => {
                setAuthMode('native');
                setSshConnected(false);
              }}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition ${
                authMode === 'native' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-primary-foreground'
              }`}
            >
              <Terminal className="w-3 h-3" />
              免密终端
            </button>
            <button
              onClick={() => {
                setAuthMode('ssh');
                setSshConnected(false);
              }}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition ${
                authMode === 'ssh' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Lock className="w-3 h-3" />
              SSH 密码登录
            </button>
          </div>

          <div className="flex items-center gap-1">
            {[
              { label: 'Ctrl+C', seq: '\x03' },
              { label: 'Ctrl+D', seq: '\x04' },
              { label: 'Ctrl+L', seq: '\x0c' },
              { label: 'Tab', seq: '\t' },
              { label: 'Esc', seq: '\x1b' },
              { label: '↑', seq: '\x1b[A' },
              { label: '↓', seq: '\x1b[B' },
            ].map((btn) => (
              <button
                key={btn.label}
                onClick={() => sendSpecial(btn.seq)}
                className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] font-mono text-slate-200 border border-slate-700/80 transition"
              >
                {btn.label}
              </button>
            ))}
          </div>
        </div>

        <button
          onClick={reopenShell}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700/80 shrink-0 transition"
        >
          <RotateCcw className="w-3 h-3" />
          {authMode === 'ssh' ? '重新登录 SSH' : '重启会话'}
        </button>
      </div>

      {/* Password / Key SSH login overlay */}
      {authMode === 'ssh' && !sshConnected && (
        <div className="absolute inset-x-0 bottom-0 top-10 z-20 flex items-center justify-center bg-background/95 backdrop-blur-sm p-4 overflow-y-auto">
          <form
            onSubmit={handleSSHLogin}
            className="w-full max-w-sm rounded-2xl border border-slate-700/80 bg-card p-5 shadow-2xl space-y-3.5"
          >
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center">
                <KeyRound className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-semibold text-white">SSH 系统账号登录</div>
                <div className="text-[11px] text-slate-400">支持 AES-256 加密保存至 Cloudflare 数据库免密自动登录</div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label className="block text-[11px] text-slate-400 mb-1">用户名</label>
                <input
                  value={sshUser}
                  onChange={(e) => setSshUser(e.target.value)}
                  required
                  placeholder="root / administrator"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">SSH 端口</label>
                <input
                  type="number"
                  value={sshPort}
                  onChange={(e) => setSshPort(Number(e.target.value) || 22)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex items-center gap-3 text-[11px] text-slate-400">
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input type="radio" checked={!useKeyAuth} onChange={() => setUseKeyAuth(false)} /> 密码登录
              </label>
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input type="radio" checked={useKeyAuth} onChange={() => setUseKeyAuth(true)} /> 私钥登录
              </label>
            </div>

            {!useKeyAuth ? (
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">登录密码</label>
                <input
                  type="password"
                  value={sshPass}
                  onChange={(e) => setSshPass(e.target.value)}
                  required
                  autoFocus
                  placeholder="输入目标系统 SSH 密码"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            ) : (
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">SSH 私钥 (PEM / OpenSSH)</label>
                <textarea
                  rows={4}
                  value={sshKey}
                  onChange={(e) => setSshKey(e.target.value)}
                  required
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-[11px] font-mono text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            )}

            <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={saveToCloud}
                onChange={(e) => setSaveToCloud(e.target.checked)}
              />
              <span>加密保存到我的 Cloudflare 数据库（所有端自动登录）</span>
            </label>

            <div className="flex gap-2">
              <button
                type="submit"
                disabled={!connected}
                className="flex-1 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-medium transition"
              >
                {connected ? '立即登录 SSH 终端' : '正在等待通道建立...'}
              </button>
              {savedCloudSsh && deviceId && (
                <button
                  type="button"
                  onClick={() => {
                    fetchApi(`/api/devices/${deviceId}/credentials?kind=ssh`, { method: 'DELETE' }).catch(() => {});
                    setSavedCloudSsh(null);
                    setSshPass('');
                    setSshKey('');
                  }}
                  className="px-3 py-2 rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-300 text-xs hover:bg-rose-500/20 transition"
                >
                  清除保存
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      <div className="flex-1 min-h-0 min-w-0 p-2 overflow-hidden">
        <div ref={containerRef} className="w-full h-full overflow-hidden" />
      </div>
    </div>
  );
};
