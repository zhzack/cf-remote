import React, { useState } from 'react';
import { Monitor, Zap, Download, Copy, Check, X, Terminal, Globe } from 'lucide-react';
import { RDPTicketResponse } from '../types';

interface Props {
  ticket: RDPTicketResponse;
  onOpenWebRDP?: () => void;
  onClose: () => void;
}

export const NativeRDPModal: React.FC<Props> = ({ ticket, onOpenWebRDP, onClose }) => {
  const [copiedKey, setCopiedKey] = useState('');

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1800);
    } catch {}
  };

  const launchNativeProtocol = () => {
    window.location.href = ticket.cfremote_uri;
  };

  const downloadRdpFile = (targetAddr: string, suffix: string) => {
    const content = [
      `full address:s:${targetAddr}`,
      'prompt for credentials:i:1',
      'administrative session:i:0',
      'smart sizing:i:1',
      'dynamic resolution:i:1',
      'audiomode:i:0',
      'redirectclipboard:i:1',
      'authentication level:i:2',
      '',
    ].join('\r\n');
    const blob = new Blob([content], { type: 'application/x-rdp' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${ticket.device.slug || ticket.device.name}-${suffix}.rdp`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
      <div className="w-full max-w-lg rounded-2xl border border-slate-700/80 bg-[#0f1624] p-5 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 flex items-center justify-center">
              <Monitor className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">
                Windows 原生远程桌面 (RDP · {ticket.device.name})
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                同局域网自动千兆直连，异地自动加密隧道透传，支持声音 / 多屏 / 剪贴板
              </p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 1-click native mstsc launch via cfremote:// protocol */}
        <div className="rounded-xl border border-indigo-500/35 bg-indigo-500/10 p-3.5 space-y-2.5">
          <div className="text-xs font-medium text-indigo-200 flex items-center gap-1.5">
            <Zap className="w-4 h-4 text-indigo-400" />
            方式一：一键拉起 Windows 自带远程桌面 (mstsc.exe)
          </div>
          <p className="text-[11px] text-slate-300 leading-relaxed">
            已自动尝试唤起本机 <code className="text-indigo-200">cfremote://</code> 协议：若同局域网将直连{' '}
            <code className="text-emerald-300">{ticket.lan_ip || '-'}:{ticket.port}</code>，若在异地将自动启动本地加密隧道并打开系统自带 mstsc。
          </p>
          <button
            onClick={launchNativeProtocol}
            className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 transition"
          >
            <Zap className="w-3.5 h-3.5" />
            立即拉起 Windows 原生 RDP (mstsc)
          </button>
          {onOpenWebRDP && (
            <button
              onClick={onOpenWebRDP}
              className="w-full py-2 rounded-xl bg-blue-600/20 hover:bg-blue-600/35 border border-blue-500/40 text-blue-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition"
            >
              <Globe className="w-3.5 h-3.5" />
              不想用客户端？直接在浏览器打开「网页 RDP」
            </button>
          )}
        </div>

        {/* Download .rdp files (works on Mac Windows App / iPhone / Android / Windows without local agent) */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-2.5">
          <div className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
            <Download className="w-3.5 h-3.5 text-sky-400" />
            方式二：下载 .rdp 配置文件（Mac / iPhone / Android / 无 Agent 电脑）
          </div>
          <div className="grid grid-cols-2 gap-2">
            {ticket.lan_ip && (
              <button
                onClick={() => downloadRdpFile(`${ticket.lan_ip}:${ticket.port}`, 'lan')}
                className="py-2 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-emerald-300 inline-flex items-center justify-center gap-1.5 transition"
              >
                <Download className="w-3.5 h-3.5" />
                局域网直连 .rdp
              </button>
            )}
            <button
              onClick={() => downloadRdpFile('127.0.0.1:13389', 'tunnel')}
              className="py-2 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-sky-300 inline-flex items-center justify-center gap-1.5 transition"
            >
              <Download className="w-3.5 h-3.5" />
              异地隧道 .rdp (:13389)
            </button>
          </div>
        </div>

        {/* Manual CLI command */}
        <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-3 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1">
              <Terminal className="w-3.5 h-3.5 text-emerald-400" />
              命令行手动建立异地 RDP 隧道（新开终端运行）
            </span>
            <button
              onClick={() => copyText('cmd', ticket.tcp_proxy_cmd)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
            >
              {copiedKey === 'cmd' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              复制
            </button>
          </div>
          <div className="font-mono text-[11px] text-emerald-300 break-all">{ticket.tcp_proxy_cmd}</div>
          <div className="text-[10px] text-slate-500">
            运行后再执行 <code className="text-slate-300">mstsc /v:127.0.0.1:13389</code>（注意：Windows 不允许自己 RDP 远程连接自己本机，请从另一台 Win/Mac/手机连接）
          </div>
        </div>
      </div>
    </div>
  );
};
