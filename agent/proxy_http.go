package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type HTTPProxyRequest struct {
	TargetURL string            `json:"target_url"`
	Method    string            `json:"method"`
	Path      string            `json:"path"`
	Headers   map[string]string `json:"headers"`
	BodyB64   string            `json:"body_b64,omitempty"`
}

type HTTPProxyResponse struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
	BodyB64 string            `json:"body_b64,omitempty"`
	Error   string            `json:"error,omitempty"`
}

func isLinkLocalOrMetadataIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	return ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast()
}

var proxyDialer = &net.Dialer{
	Timeout:   10 * time.Second,
	KeepAlive: 30 * time.Second,
}

var proxyHTTPClient = &http.Client{
	Timeout: 25 * time.Second,
	Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			if ip := net.ParseIP(host); ip != nil {
				if isLinkLocalOrMetadataIP(ip) {
					return nil, fmt.Errorf("blocked link-local/metadata IP: %s", ip.String())
				}
				return proxyDialer.DialContext(ctx, network, addr)
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("resolve %s failed: %w", host, err)
			}
			for _, ipAddr := range ips {
				if isLinkLocalOrMetadataIP(ipAddr.IP) {
					return nil, fmt.Errorf("blocked host %s resolving to link-local/metadata IP %s", host, ipAddr.IP.String())
				}
			}
			return proxyDialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
	},
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func validateProxyTargetURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("invalid target_url: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("unsupported target_url scheme: %q", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return fmt.Errorf("target_url missing host")
	}
	if ip := net.ParseIP(host); ip != nil && isLinkLocalOrMetadataIP(ip) {
		return fmt.Errorf("target_url IP %s is forbidden (link-local/metadata)", ip.String())
	}
	return nil
}

func HandleHTTPProxyRequest(reqID string, raw json.RawMessage, sendSig func(SignalMessage)) {
	var pReq HTTPProxyRequest
	if err := json.Unmarshal(raw, &pReq); err != nil {
		sendSig(SignalMessage{
			Type:    "http_proxy_resp",
			ReqID:   reqID,
			Payload: mustJSON(HTTPProxyResponse{Status: 400, Error: "invalid proxy request"}),
		})
		return
	}

	if err := validateProxyTargetURL(pReq.TargetURL); err != nil {
		sendSig(SignalMessage{
			Type:    "http_proxy_resp",
			ReqID:   reqID,
			Payload: mustJSON(HTTPProxyResponse{Status: 403, Error: err.Error()}),
		})
		return
	}

	base := strings.TrimRight(strings.TrimSpace(pReq.TargetURL), "/")
	path := pReq.Path
	if path == "" {
		path = "/"
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	fullURL := base + path

	var bodyReader io.Reader
	if pReq.BodyB64 != "" {
		if b, err := base64.StdEncoding.DecodeString(pReq.BodyB64); err == nil {
			bodyReader = bytes.NewReader(b)
		}
	}

	method := pReq.Method
	if method == "" {
		method = "GET"
	}
	req, err := http.NewRequest(method, fullURL, bodyReader)
	if err != nil {
		sendSig(SignalMessage{
			Type:    "http_proxy_resp",
			ReqID:   reqID,
			Payload: mustJSON(HTTPProxyResponse{Status: 502, Error: err.Error()}),
		})
		return
	}

	for k, v := range pReq.Headers {
		kl := strings.ToLower(k)
		if kl == "host" || kl == "accept-encoding" || kl == "content-length" || kl == "connection" || strings.HasPrefix(kl, "cf-") {
			continue
		}
		req.Header.Set(k, v)
	}
	req.Header.Set("Accept-Encoding", "identity")

	resp, err := proxyHTTPClient.Do(req)
	if err != nil {
		sendSig(SignalMessage{
			Type:    "http_proxy_resp",
			ReqID:   reqID,
			Payload: mustJSON(HTTPProxyResponse{Status: 502, Error: "本地目标服务连接失败: " + err.Error()}),
		})
		return
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 12*1024*1024))
	respHeaders := make(map[string]string, len(resp.Header))
	for k, vals := range resp.Header {
		kl := strings.ToLower(k)
		if kl == "transfer-encoding" || kl == "connection" || kl == "content-length" {
			continue
		}
		respHeaders[k] = strings.Join(vals, ", ")
	}

	sendSig(SignalMessage{
		Type:  "http_proxy_resp",
		ReqID: reqID,
		Payload: mustJSON(HTTPProxyResponse{
			Status:  resp.StatusCode,
			Headers: respHeaders,
			BodyB64: base64.StdEncoding.EncodeToString(respBody),
		}),
	})
}
