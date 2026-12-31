import React, { useState } from 'react';
import { Zap, Download, Copy, Check, Terminal, Globe } from 'lucide-react';
import { Button, Modal, toast } from '@b1uegrey/ui';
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
      toast.success('已复制到剪贴板');
      setTimeout(() => setCopiedKey(''), 1800);
    } catch {
      // ignore clipboard errors
    }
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
    toast.success('已生成并下载 .rdp 配置文件');
  };

  return (
    <Modal
      open={true}
      onOpenChange={(open) => !open && onClose()}
      title={`Windows 原生远程桌面 (RDP · ${ticket.device.name})`}
      description="同局域网自动千兆直连，异地自动加密隧道透传，支持声音 / 多屏 / 剪贴板"
      className="max-w-lg"
    >
      <div className="space-y-4">
        <div className="rounded-xl border border-border bg-muted/40 p-3.5 space-y-2.5">
          <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
            <Zap className="w-3.5 h-3.5 text-emerald-500" />
            方式一：一键拉起 Windows 自带远程桌面 (mstsc.exe)
          </div>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            已自动尝试唤起本机 <code className="font-mono text-foreground">cfremote://</code> 协议：若同局域网将直连{' '}
            <code className="font-mono text-emerald-400">
              {ticket.lan_ip || '-'}:{ticket.port}
            </code>
            ，若在异地将自动启动本地加密隧道并打开系统自带 mstsc。
          </p>
          <div className="space-y-2 pt-0.5">
            <Button onClick={launchNativeProtocol} className="w-full h-9 text-xs">
              <Zap className="w-3.5 h-3.5" />
              立即拉起 Windows 原生 RDP (mstsc)
            </Button>
            {onOpenWebRDP && (
              <Button variant="outline" onClick={onOpenWebRDP} className="w-full h-9 text-xs">
                <Globe className="w-3.5 h-3.5" />
                不想用客户端？直接在浏览器打开「网页 RDP」
              </Button>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-border bg-muted/30 p-3.5 space-y-2.5">
          <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
            <Download className="w-3.5 h-3.5 text-muted-foreground" />
            方式二：下载 .rdp 配置文件（Mac / iPhone / Android）
          </div>
          <div className="grid grid-cols-2 gap-2">
            {ticket.lan_ip && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => downloadRdpFile(`${ticket.lan_ip}:${ticket.port}`, 'lan')}
              >
                <Download className="w-3.5 h-3.5 text-emerald-400" />
                局域网直连 .rdp
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => downloadRdpFile('127.0.0.1:13389', 'tunnel')}
            >
              <Download className="w-3.5 h-3.5" />
              异地隧道 .rdp (:13389)
            </Button>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-muted/30 p-3.5 space-y-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <Terminal className="w-3.5 h-3.5" />
              命令行手动建立加密隧道（无协议注册时）
            </span>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => copyText('cmd', ticket.tcp_proxy_cmd)}
            >
              {copiedKey === 'cmd' ? (
                <Check className="w-3 h-3 text-emerald-400" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
              复制
            </Button>
          </div>
          <pre className="text-[11px] font-mono text-emerald-400 bg-background border border-border rounded-lg p-2.5 overflow-x-auto whitespace-pre-wrap break-all">
            {ticket.tcp_proxy_cmd}
          </pre>
          <p className="text-[10px] text-muted-foreground">
            运行后再执行 <code className="font-mono text-foreground">mstsc /v:127.0.0.1:13389</code>（Windows 不允许远程连接自己本机）
          </p>
        </div>
      </div>
    </Modal>
  );
};
