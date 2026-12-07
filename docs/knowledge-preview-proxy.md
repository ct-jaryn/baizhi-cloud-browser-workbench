# 网页预览 HTTPS 代理

可将 `scripts/knowledge-https-proxy.ts` 部署到百智云可访问的网络节点。它接收经过 TLS 和 Basic 认证的 HTTPS CONNECT，解析目标域名的 A 与 AAAA 记录，确认所有答案为公网地址后连接其中一个已校验的数值地址。网页与浏览器之间仍使用目标站点的 TLS。

使用 Node.js 24。将下列变量注入代理进程，再运行 `node scripts/knowledge-https-proxy.ts`。

| 变量 | 用途 |
| --- | --- |
| `KNOWLEDGE_PROXY_TLS_CERT_FILE` | 与代理公网主机名匹配且受信的证书链文件 |
| `KNOWLEDGE_PROXY_TLS_KEY_FILE` | 上述证书的私钥文件 |
| `KNOWLEDGE_PROXY_USERNAME` | 代理认证用户名 |
| `KNOWLEDGE_PROXY_PASSWORD` | 至少 24 字节的代理认证密码 |
| `KNOWLEDGE_PROXY_HOST` | 监听地址，默认 `127.0.0.1` |
| `KNOWLEDGE_PROXY_PORT` | 监听端口，默认 `8443` |
| `KNOWLEDGE_PROXY_MAX_CONNECTIONS` | 同时连接上限，默认 128，可配置 32 至 4096 |
| `KNOWLEDGE_PROXY_MAX_PENDING_DNS` | 同时 DNS 查询上限，默认 32，可配置 1 至 512，且不超过连接上限 |

部署时为百智云流量限制允许来源和入口连接速率。TLS 握手和请求头在认证完成前就会占用连接名额。按一个浏览器会开启多个隧道预留连接数与文件描述符，并用实际页面负载验证容量。每条隧道有独立的流量、空闲与时长上限。

在百智云将该地址登记为自有 HTTPS 代理，并验证证书、认证及代理连通性。然后将返回的 `prx_…` 编号设置为 API 和全部 Worker 的 `KNOWLEDGE_WEB_PROXY_ID`。验证预览会话的其他出站路径也已隔离，使用公开测试页验收网页文本和原会话释放。[百智云自有代理指南](https://capybrowser.app.baizhi.cloud/docs/reference-egress.md#自有代理http--socks5)
