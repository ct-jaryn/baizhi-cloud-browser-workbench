# Connect an AI agent to Baizhi Cloud Browser Workbench

Use this guide when your agent already has a model and needs a remote browser to read or operate a website. The self-hosted workbench exposes the Model Context Protocol (MCP) and an HTTP API. Baizhi Cloud CapyBrowser runs the browser. Tool discovery works before you configure a provider key and creates no browser session.

## Inspect the HTTP catalog

Set the URL to your workbench deployment. The default local Compose port is 7476. The example uses curl and jq. You can also open the catalog URL directly in a browser.

```sh
WORKBENCH_URL=http://127.0.0.1:7476
curl --fail --silent --show-error "$WORKBENCH_URL/api/agent/catalog" |
  jq '{version, browserTargets: [.browserTargets[] | {deviceId, enabled}]}'
```

On a fresh deployment with no provider credentials, the target is disabled.

```json
{"version":1,"browserTargets":[{"deviceId":"capybrowser","enabled":false}]}
```

The full response includes `browserTools` with their input schemas and `commands` with the HTTP operation names. This discovery request is public. An enabled target means the workbench has provider credentials configured. A successful `task_start` receipt confirms it can control a particular browser.

## Connect an MCP client

Use Streamable HTTP with your workbench URL plus `/mcp`. Set the HTTP header to `Authorization: Bearer <workbench-access-token>`. Use HTTPS for a remote deployment. The administrator configures the CapyBrowser provider key on the server. The agent connects with its workbench token.

| Workbench deployment | How to obtain the token |
| --- | --- |
| Internal edition for local testing | The operator sets a random `EXTERNAL_ACCESS_TOKEN` of at least 24 characters in the server environment and restarts the API. Use this value with a direct HTTP or Streamable HTTP client. |
| Full edition with per-agent approval | Ask the administrator for a browser-access enrollment key. Send `POST /api/agent/connect` with the key as Bearer and `{"name":"My browser agent"}` as JSON. The HTTP 202 response contains `accessToken` and `pollUrl`. Store the token privately, then GET the returned path on the same workbench with that token as Bearer. When `status` is `approved`, use the same token at `/mcp`. |

Let your MCP client initialize the connection and run `tools/list`. Look for `browser_targets`, `task_begin` and `read_page`. For a read-only first call, send the following parameters to `tools/call`.

```json
{"name":"browser_targets","arguments":{}}
```

Read `result.structuredContent.browserTargets` for the target ID and its `enabled` flag. This call lists configuration without contacting the cloud browser provider.

For a stdio-only client, install the repository dependencies with `npm ci` under Node.js 24 or later. Configure the client to launch `node /absolute/path/to/baizhi-cloud-browser-workbench/scripts/stdio-mcp.mjs`. Supply `JARYN_MCP_URL` and `JARYN_MCP_ACCESS_TOKEN` in the process environment. The bridge expects a workbench-issued, approved token for browser access. [Example client configuration](external-access.md#本地-stdio-桥接) · [Bridge configuration checks](../scripts/mcp-client-config.mjs)

## Run an authorized browser task

A running Worker and configured CapyBrowser credentials are required for live browser actions. These sessions consume provider resources. Use a target site and account you have permission to operate.

1. Call `task_begin` with a title and a unique `idempotencyKey`. Save the returned `task.id` and pass it as `externalTaskId` to subsequent calls.
2. Call `task_start` for that ID, then use tools such as `tabs_create` and `read_page`. Use the input schemas from `tools/list`. Give each write or other side effect a stable `requestId`. When retrying the same action, reuse its ID and parameters.
3. If a call is pending, poll `job_status` with the original task and job IDs. If a write has an uncertain outcome, inspect the page and record the evidence with `task_verify_action` before attempting another write.
4. Finish with `task_end`, or cancel with `task_stop`. Poll `task_status` and check `browser.status` is `released` for any session you started.

HTTP-only agents can use the same lifecycle through `POST /api/agent/call`. Map the MCP names to HTTP commands using the [protocol walkthrough](external-access.md#一次普通外部任务). The [MCP tool definitions](../apps/api/mcp.ts) and [HTTP catalog implementation](../apps/api/external.ts) document the available parameters and receipts.

[Project overview](../README.md) · [简体中文接入指南](external-access.md) · [Deployment settings](deployment.md)
