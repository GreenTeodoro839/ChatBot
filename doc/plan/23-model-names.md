# 模型按名字识别

目标：前端只认名字。它不知道供应商 id 和模型 id，看到的是供应商名和模型名，请求里带的也是这两个名字。2026-11-30 定，M5 之后加的，用户的要求。

## 协议

- `GET /api/models` 返回 `providers: [{ name, models: [{ name, levels, canDisable, available }] }]`，没有 id，见 [02-protocol.md](02-protocol.md)。
- `POST /api/chat` 的 `model` 是 `{ provider, name }`，两个都是名字。`start` 事件的 `model` 也是。别的形状按不合法的请求处理。
- 会话里回答的 `model` 是 `{ provider, name }`，没记录时是 `null`。
- 供应商 id 和模型 id 只在后端里有用：配置里按 id 写，交给 pi-ai 的也是 id。`replay` 里 pi-ai 的原始消息照旧带着自己的 `provider`、`model` 字段，前端把它当不透明数据。

## 名字唯一

名字成了标识，所以要唯一。后端在监听端口之前检查，有重名就报错退出，不启动服务。检查要早于打开会话数据库和清理上次留下的沙箱容器。

- 供应商名在全部供应商里唯一。不写 `name` 时用 `id`。
- 模型名在同一个供应商里唯一。不写 `name` 时用 pi-ai 内置目录里的名字，目录里没有就用 `id`。不同供应商之间可以同名，请求里带着供应商名。

报错列出每个重名的名字和它在配置里的位置（`providers[0]`、`providers[1].models[2]`），不含密钥。

## 其它

- 前端本地存的上次选中的模型不是 `{ provider, name }` 时读不出来，回退到第一个可用的模型。
- 在配置里给模型或者供应商改了名字，已有对话里记的还是旧名字。回答上的 `model` 只是记录，重新生成和编辑提问用的是当前选中的模型，所以不影响使用。

## 实现后记

- 重名检查在 `createModelRegistry` 里：先补全所有模型的名字，再在加载任何协议适配器和注册供应商之前比较，抛 `ConfigError`。`main.ts` 在建用户目录、打开会话数据库和清理沙箱容器之前调用它，所以报错时进程以非零状态码退出，不监听端口。
- 供应商名重复时报 `供应商名重复：Same（providers[0]、providers[1]）`；模型名在同一个供应商里查重，报 `模型名重复：Same（providers[0].models[0]、providers[0].models[1]）`。两类问题同时出现时用「；」连接，报错不含密钥。
- `getModel(供应商名, 模型名)` 用这一对名字查表。前端选中的模型是 `ModelInfo` 加上供应商名，本地保存的 `defaultModel` 也是这一对。
