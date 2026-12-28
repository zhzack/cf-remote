package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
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

var proxyHTTPClient = &http.Client{
	Timeout: 25 * time.Second,
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	},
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

	base := strings.TrimRight(pReq.TargetURL, "/")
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
