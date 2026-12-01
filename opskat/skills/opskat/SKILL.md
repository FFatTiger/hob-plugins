---
name: opskat
description: "通过 OpsKat (opsctl mcp) 管理服务器资产并执行 SSH、数据库、Redis、MongoDB、Kafka、Kubernetes、etcd、对象存储等远程运维与文件传输。"
---

# OpsKat MCP 使用规范

- **先发现再操作**：先调用 `opskat_list_assets` / `opskat_get_asset` 查看资产列表与详情。资产 `Description` 常记录已探明的系统、服务和版本信息，先读它避免重复排查。
- **首次操作某种资产类型前先调 `help`**：对某种资产类型（`ssh` / `database` / `redis` / `mongodb` / `k8s` / `kafka` / `etcd` / `oss` / `generic` 等）第一次调用 `opskat_exec` 之前，先调 `opskat_help(asset)` 加载对应语法与 `scope` 说明。
- **多机批量优先 `batch_exec`**：对 2 台及以上资产执行同类操作时，优先用 `opskat_batch_exec`，合并审批弹窗并并行执行；预期会连续触发多条同类审批时，可先调用 `opskat_request_permission` 一次申请本会话授权。
- **绝不回显凭据**：不要把密码、私钥、kubeconfig 等敏感内容原样输出给用户；工具输出中如包含敏感信息先脱敏再引用。
- **尊重用户拒绝**：一旦用户在确认卡片中拒绝了命令或权限申请，**立即停止当前任务**，不要换命令、绕路或重试，直接确认用户的决定并询问是否需要其他帮助。
