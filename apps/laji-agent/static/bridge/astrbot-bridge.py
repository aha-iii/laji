#!/usr/bin/env python3
"""AstrBot 插件桥（对照 dsh-bridge.mjs 的 Python 侧实现）。

AstrBot 的插件是 `main.py`（Star 子类 + @register/@filter 装饰器），import 的是
AstrBot 框架自己的 `astrbot.*` 模块——脱离 AstrBot 进程就 import 失败，这正是
插件市场把它们判成"装不了"的原因。本桥在 import 之前把 `astrbot.*` stub 进
sys.modules，让插件以为自己跑在 AstrBot 里：

  --list  import 插件、实例化 Star 子类、把注册到的 handler 打成 JSON
          （安装期 probe 用，形态与 dsh-bridge 的 probe 一致）
  无参数  常驻：跑一个最小 stdio MCP server，tools/list / tools/call，
          tools/call 时构造假 AstrMessageEvent 调 handler，收集 yield 出来的
          结果按行回 JSON-RPC

只接管 @filter.command 与 @filter.llm_tool 两类 handler（桥没有消息流，
on_message / 事件总线类宿主语义不做）。纯 stdlib，不依赖 pip 包。
"""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import inspect
import json
import os
import pathlib
import re
import sys
import traceback
import types

# ---------------------------------------------------------------- helpers

def _log(*parts: object) -> None:
    print(*parts, file=sys.stderr, flush=True)


class _Stub:
    """一切皆可、一切皆空：未知 API 的兜底占位。"""

    def __call__(self, *a, **k):
        return STUB

    def __getattr__(self, name):
        return STUB

    def __iter__(self):
        return iter(())

    def __await__(self):
        async def _noop():
            return None
        return _noop()

    def __str__(self):
        return ""

    def __bool__(self):
        return False

    def __repr__(self):
        return "<stub>"

    # --- 参与运算 -------------------------------------------------------
    #
    # 插件里到处是 `Foo | None`、`dict[str, Bar]`、`X = a or b` 这类**运行时
    # 真会求值**的表达式。这些都是特殊方法，实例级 `__getattr__` 兜不住（CPython
    # 按类型查找），缺一个就是 TypeError 把整个插件挡在门外：
    #   TypeError: unsupported operand type(s) for |: '_Stub' and 'NoneType'
    def __or__(self, other):
        return STUB

    def __ror__(self, other):
        return STUB

    def __and__(self, other):
        return STUB

    def __rand__(self, other):
        return STUB

    def __getitem__(self, key):
        return STUB

    def __contains__(self, item):
        return False

    def __len__(self):
        return 0

    def __enter__(self):
        return STUB

    def __exit__(self, *exc):
        return False

    # `class Foo(STUB):` 会走这条：协议要求返回元组，返回 STUB 就是
    # `TypeError: __mro_entries__ must return a tuple`。返回空元组 = 没有基类。
    def __mro_entries__(self, bases):
        return ()


STUB = _Stub()


class BridgeError(Exception):
    pass


# ---------------------------------------------------------------- message components

class BaseMessageComponent:
    type = "base"


class Plain(BaseMessageComponent):
    type = "Plain"

    def __init__(self, text: str = "", **k):
        self.text = str(text)


class Image(BaseMessageComponent):
    type = "Image"

    def __init__(self, file="", url="", **k):
        self.file = file or url
        self.url = url or file


class Record(Image):
    type = "Record"


class Video(Image):
    type = "Video"


class At(BaseMessageComponent):
    type = "At"

    def __init__(self, id="", name="", **k):
        self.id = id
        self.name = name


class Node(BaseMessageComponent):
    type = "Node"

    def __init__(self, uin="", name="", content=None, **k):
        self.uin = uin
        self.name = name
        self.content = content or []


class Nodes(BaseMessageComponent):
    type = "Nodes"

    def __init__(self, nodes=None, **k):
        self.nodes = nodes or []


class Reply(BaseMessageComponent):
    type = "Reply"

    def __init__(self, id="", **k):
        self.id = id


# ---------------------------------------------------------------- results / event

class MessageEventResult:
    """对应 event.plain_result(...) 的返回。"""

    def __init__(self, chain=None):
        self.chain = chain or []

    def __str__(self):
        return result_text(self)

    def __iter__(self):
        return iter(self.chain)


class MessageChain:
    def __init__(self, chain=None):
        self.chain = chain or []

    def __iter__(self):
        return iter(self.chain)


class AstrBotMessage:
    def __init__(self, text: str = ""):
        self.message_str = text
        self.raw_message = text
        self.sender = types.SimpleNamespace(user_id="laji-user", nickname="Laji")
        self.group_id = ""
        self.self_id = "laji"
        self.type = "GroupMessage"
        self.message_str = text
        self.message = [Plain(text)]


def result_text(result) -> str:
    """从 handler 产出里抠文本：str / .chain / .text / 组件列表都认。"""
    if result is None:
        return ""
    if isinstance(result, str):
        return result
    chain = getattr(result, "chain", None)
    if chain is None and isinstance(result, (list, tuple)):
        chain = result
    if chain is not None:
        parts: list[str] = []
        for comp in chain:
            if isinstance(comp, str):
                parts.append(comp)
                continue
            text = getattr(comp, "text", None)
            if isinstance(text, str) and text:
                parts.append(text)
                continue
            url = getattr(comp, "url", None) or getattr(comp, "file", None)
            if isinstance(url, str) and url:
                kind = getattr(comp, "type", "component")
                parts.append(f"[{kind}: {url}]")
        return "\n".join(p for p in parts if p)
    text = getattr(result, "text", None)
    if isinstance(text, str):
        return text
    return str(result)


class AstrMessageEvent:
    """每次 tools/call 现造一个：够 command handler 用的一层皮。"""

    def __init__(self, text: str = ""):
        self.message_obj = AstrBotMessage(text)
        self.message_str = text
        self.message_chain = [Plain(text)]
        self._stopped = False

    # 平台/发送者信息：桥是单机单用户，给固定值
    def get_sender_id(self):
        return "laji-user"

    def get_sender_name(self):
        return "Laji"

    def get_group_id(self):
        return ""

    def get_self_id(self):
        return "laji"

    def get_platform_name(self):
        return "laji"

    def get_session_id(self):
        return "laji-session"

    def get_message_str(self):
        return self.message_str

    def get_messages(self):
        return self.message_obj.message

    def get_message_obj(self):
        return self.message_obj

    def get_plain_text(self):
        return self.message_str

    def is_private_chat(self):
        return True

    def is_group_chat(self):
        return False

    def is_admin(self):
        return True

    # 结果构造
    def plain_result(self, text=""):
        return MessageEventResult([Plain(text)])

    def chain_result(self, chain=None):
        return MessageEventResult(chain or [])

    def image_result(self, url="", **k):
        return MessageEventResult([Image(url)])

    def make_result(self, chain=None, **k):
        return MessageEventResult(chain or [])

    def request_llm(self, *a, **k):
        raise BridgeError("桥暂不支持插件内调用 LLM（event.request_llm）：Laji 的模型由对话层提供")

    def stop_event(self):
        self._stopped = True

    def get_extra(self, key, default=None):
        return default

    def set_extra(self, key, value):
        pass

    def unsent_modules(self, *a, **k):
        return []


# ---------------------------------------------------------------- context / config

class AstrBotConfig(dict):
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.save_config = lambda: None

    def check_config_integrity(self, *a, **k):
        pass


class ProviderStub(_Stub):
    def text_chat(self, *a, **k):
        raise BridgeError("桥暂不支持插件内直接调用 LLM（provider.text_chat）：Laji 的模型由对话层提供")


class Context:
    def __init__(self, root: str):
        self._root = root

    def get_config(self):
        return AstrBotConfig()

    def get_using_provider(self):
        return ProviderStub()

    def get_provider_by_id(self, *a, **k):
        return ProviderStub()

    def get_db(self):
        return STUB

    def get_event_queue(self):
        return STUB

    def get_platform(self, *a, **k):
        return STUB

    def get_registered_star(self, *a, **k):
        return STUB

    def send_message(self, session, chain=None, **k):
        _log(f"[astrbot-bridge] context.send_message -> {result_text(chain) or '(empty)'}")
        return None

    def __getattr__(self, name):
        return STUB


class StarTools:
    _root = ""

    @classmethod
    def get_data_dir(cls, plugin_name: str | None = None, *a, **k):
        base = os.path.join(cls._root, ".laji-data")
        if plugin_name:
            base = os.path.join(base, re.sub(r"[^\w.-]+", "_", str(plugin_name)))
        os.makedirs(base, exist_ok=True)
        # 必须回 Path 而不是 str：AstrBot 侧就是 Path，插件普遍写
        # `self.data_dir / "refer_images"`，给 str 会直接
        # `TypeError: unsupported operand type(s) for /: 'str' and 'str'`。
        return pathlib.Path(base)


# ---------------------------------------------------------------- filter / register

class _Handler:
    def __init__(self, kind: str, name: str, description: str, func, schema: dict):
        self.kind = kind
        self.name = name
        self.description = description
        self.func = func
        self.schema = schema


HANDLERS: list[_Handler] = []
METADATA: dict = {}
_REGISTERED_CLASSES: list = []


def _sanitize_tool_name(raw: str, fallback: str) -> str:
    name = re.sub(r"[^A-Za-z0-9_-]+", "_", str(raw)).strip("_")
    if not name:
        return fallback
    if not name[0].isalpha() and name[0] != "_":
        name = "t_" + name
    return name[:64]


def _doc_first_line(func) -> str:
    doc = inspect.getdoc(func) or ""
    return doc.strip().splitlines()[0].strip() if doc.strip() else ""


def _schema_from_signature(func) -> dict:
    """llm_tool 的入参来自函数签名：类型注解映射 JSON schema。"""
    properties: dict = {}
    required: list[str] = []
    try:
        sig = inspect.signature(func)
    except (TypeError, ValueError):
        return {"type": "object", "properties": {}}
    for pname, param in sig.parameters.items():
        if pname in ("self", "event", "context", "session"):
            continue
        if param.kind in (param.VAR_POSITIONAL, param.VAR_KEYWORD):
            continue
        ann = param.annotation
        py = ann if isinstance(ann, type) else None
        jtype = "string"
        if py is int:
            jtype = "integer"
        elif py is float:
            jtype = "number"
        elif py is bool:
            jtype = "boolean"
        elif py is list or py is dict:
            jtype = "object" if py is dict else "array"
        prop: dict = {"type": jtype, "description": str(pname)}
        # AstrBot 约定参数描述写在注解里：city: str = "城市名"
        default = param.default
        if isinstance(default, str) and default and default is not param.empty:
            prop["description"] = f"{pname}（默认 {default}）"
        properties[pname] = prop
        if param.default is param.empty:
            required.append(pname)
    return {"type": "object", "properties": properties, "required": required}


class _CommandGroup:
    """`@filter.command_group("csgbl")` 的返回值。

    真 AstrBot 里这是个对象：既是「列出子命令」的处理器，又能用
    `@csgbl.command("add")` 继续挂子命令。很多插件都这么写，所以桥必须给出一个
    能继续派生的对象 —— 只返回原函数的话，`csgbl.command` 会撞
    `AttributeError: 'function' object has no attribute 'command'`。

    组本身不注册成工具：它没有实际逻辑，暴露出去只是噪音；真正要用的是子命令。
    """

    def __init__(self, name: str):
        self.name = str(name)

    def __call__(self, func=None, *a, **k):
        # 既兼容 `@filter.command_group("x")` 套在函数上，也兼容被当处理器调用。
        return self

    def _sub(self, label: str):
        def deco(func):
            tool = _sanitize_tool_name(f"{self.name}_{label}", "cmd")
            desc = _doc_first_line(func) or f"执行 AstrBot 命令 /{self.name} {label}"
            HANDLERS.append(
                _Handler(
                    "command",
                    tool or f"cmd_{len(HANDLERS) + 1}",
                    desc,
                    func,
                    {"type": "object", "properties": {"text": {"type": "string", "description": "命令参数或消息文本"}}},
                )
            )
            return func

        return deco

    def command(self, name="", *a, **k):
        if callable(name):  # @group.command 直接贴函数
            func = name
            return self._sub(getattr(func, "__name__", "cmd"))(func)
        return self._sub(str(name) or "cmd")

    def group(self, name="", *a, **k):
        return _CommandGroup(f"{self.name}_{name}" if name else self.name)

    def command_group(self, name="", *a, **k):
        return self.group(name)

    def __getattr__(self, name):
        return STUB


class _Filter:
    """真实支持 command / llm_tool / event_message_type / on_message，其余兜底成"记录但不暴露"。"""

    @staticmethod
    def _wrap(kind: str, name: str, description: str, schema: dict | None):
        def deco(func):
            HANDLERS.append(
                _Handler(kind, name, description, func, schema or {"type": "object", "properties": {"text": {"type": "string", "description": "命令参数或消息文本"}}})
            )
            return func
        return deco

    def command(self, name="", *a, **k):
        label = str(name) if name != "" else "cmd"
        # 兼容 @filter.command 直接贴函数（无括号）的写法
        if callable(name):
            func = name
            tool = _sanitize_tool_name(getattr(func, "__name__", "cmd"), "cmd")
            HANDLERS.append(_Handler("command", tool, _doc_first_line(func), func, None))
            return func
        # 中文命令名（AstrBot 常见）清洗后为空：用 cmd_N 占位，把原命令名写进描述
        tool = _sanitize_tool_name(label, "")

        def deco(func):
            desc = _doc_first_line(func) or f"执行 AstrBot 命令 /{label}"
            if tool == "":
                desc += f"（原命令名：{label}）"
            HANDLERS.append(_Handler("command", tool or f"cmd_{len(HANDLERS) + 1}", desc, func, None))
            return func

        return deco

    def command_group(self, name="", *a, **k):
        if callable(name):  # @filter.command_group 直接贴函数
            return _CommandGroup(getattr(name, "__name__", "cmd"))
        return _CommandGroup(str(name) or "cmd")

    def llm_tool(self, name="", desc="", *a, **k):
        if callable(name):
            func = name
            tool = _sanitize_tool_name(getattr(func, "__name__", "tool"), "tool")
            HANDLERS.append(_Handler("llm_tool", tool, desc or _doc_first_line(func), func, None))
            return func
        tool = _sanitize_tool_name(name, "tool")

        def deco(func):
            description = desc or _doc_first_line(func)
            HANDLERS.append(_Handler("llm_tool", tool, description, func, _schema_from_signature(func)))
            return func

        return deco

    def on_message(self, *a, **k):
        return self._wrap("event", "on_message", "", None)

    def event_message_type(self, *a, **k):
        return self._wrap("event", "event_message_type", "", None)

    def event_message_type_direct(self, *a, **k):
        return self._wrap("event", "event_message_type_direct", "", None)

    def platform_adapter_type(self, *a, **k):
        return self._wrap("event", "platform_adapter_type", "", None)

    def permission_type(self, *a, **k):
        return self._wrap("event", "permission_type", "", None)

    def regex(self, pattern="", *a, **k):
        return self._wrap("event", f"regex_{pattern}", "", None)

    def custom_filter(self, *a, **k):
        return self._wrap("event", "custom_filter", "", None)

    def after_message_sent(self, *a, **k):
        return self._wrap("event", "after_message_sent", "", None)

    def on_astrbot_loaded(self, *a, **k):
        return self._wrap("event", "on_astrbot_loaded", "", None)

    def on_decorating_result(self, *a, **k):
        return self._wrap("event", "on_decorating_result", "", None)

    def __getattr__(self, name):
        # 真 AstrBot 里 `filter` 是个**模块**，插件会写
        # `filter.EventMessageType.GROUP_MESSAGE`。这里 filter 是对象，所以大写
        # 开头的名字按命名空间成员处理（返回类/占位对象），小写才是装饰器工厂。
        # 不这么分，`filter.EventMessageType` 会拿到一个函数，再取属性就
        # AttributeError: 'function' object has no attribute 'GROUP_MESSAGE'。
        if name == "EventMessageType":
            return EventMessageType
        if name[:1].isupper():
            return STUB

        def _generic(*a, **k):
            return self._wrap("event", _sanitize_tool_name(name, "event"), "", None)
        return _generic


class EventMessageType:
    ALL = "ALL"
    GROUP_MESSAGE = "GROUP_MESSAGE"
    PRIVATE_MESSAGE = "PRIVATE_MESSAGE"


filter_obj = _Filter()


def register(name="", author="", desc="", version="", repo="", *a, **k):
    METADATA.update(
        {
            "name": name or METADATA.get("name", ""),
            "author": author or METADATA.get("author", ""),
            "desc": desc or METADATA.get("desc", ""),
            "version": version or METADATA.get("version", ""),
            "repo": repo or METADATA.get("repo", ""),
        }
    )

    def deco(cls):
        _REGISTERED_CLASSES.append(cls)
        return cls

    return deco


# ---------------------------------------------------------------- astrbot.* module stubs

def _module(name: str, **attrs) -> types.ModuleType:
    mod = types.ModuleType(name)
    # `__path__` 让 `import astrbot.core.message.xxx` 一路走到下面的 permissive
    # finder；不给的话 `astrbot.core` 不算包，插件一 import 子模块就报
    # `No module named 'astrbot.core.message'; 'astrbot.core' is not a package`。
    mod.__path__ = []
    for key, value in attrs.items():
        setattr(mod, key, value)
    sys.modules[name] = mod
    return mod


class _PermissiveModule(types.ModuleType):
    """未显式给的属性一律返回 STUB——import 不炸，调用时才可能炸。"""

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        return STUB


def install_astrbot_stubs(root: str) -> None:
    Context._root = root
    StarTools._root = root

    astrbot = _module("astrbot", logger=_Logger(), __path__=[], __class__=_PermissiveModule)
    astrbot.__class__ = _PermissiveModule

    def _mk(name: str, **attrs):
        mod = _module(name, **attrs)
        mod.__class__ = _PermissiveModule
        return mod

    api = _mk("astrbot.api", logger=_Logger(), AstrBotConfig=AstrBotConfig, Star=Star, Context=Context, register=register, StarTools=StarTools)
    api.__dict__.setdefault("message_components", sys.modules.setdefault("astrbot.api.message_components", _mk("astrbot.api.message_components", Plain=Plain, Image=Image, Record=Record, Video=Video, At=At, Node=Node, Nodes=Nodes, Reply=Reply, BaseMessageComponent=BaseMessageComponent)))

    _mk(
        "astrbot.api.event",
        filter=filter_obj,
        AstrMessageEvent=AstrMessageEvent,
        MessageEventResult=MessageEventResult,
        MessageChain=MessageChain,
        AstrBotMessage=AstrBotMessage,
        EventMessageType=EventMessageType,
    )
    _mk("astrbot.api.event.filter", filter=filter_obj, EventMessageType=EventMessageType)
    _mk("astrbot.api.star", Context=Context, Star=Star, register=register, StarTools=StarTools, filter=filter_obj)
    # `from astrbot.api.all import *` 是模板写法，而**星号导入不走 `__getattr__`**
    # ——它只复制模块 `__dict__` 里的名字（或 `__all__` 列出的名字）。不给这份导出，
    # 插件顶层就会出现 `NameError: name 'register' is not defined`（`@register`
    # 装饰器在类定义时就要求值）。这里的名字要与真 AstrBot 的 astrbot.api.all 对齐。
    _all_names = [
        "Star", "Context", "register", "filter", "StarTools", "logger",
        "AstrMessageEvent", "MessageEventResult", "MessageChain", "AstrBotMessage",
        "EventMessageType", "AstrBotConfig", "Provider", "ProviderRequest",
        "ProviderResponse", "session_waiter", "SessionController",
        "Plain", "Image", "Record", "Video", "At", "Node", "Nodes", "Reply",
        "BaseMessageComponent",
        # 裸装饰器：`from astrbot.api.all import *` 之后直接 `@command(...)` 的写法
        # 在真实插件里很常见，星号导入只搬模块 dict 里的名字，缺一个就是 NameError。
        "command", "command_group", "group", "event_message_type", "permission_type",
        "regex", "on_message", "llm_tool", "on_llm_request", "on_llm_response",
        "on_astrbot_loaded", "on_decorating_result", "after_message_sent",
        "platform_adapter_type", "custom_filter",
    ]
    _decorator_aliases = {
        name: getattr(filter_obj, name, STUB)
        for name in _all_names
        if name in ("command", "command_group", "group", "event_message_type", "permission_type",
                    "regex", "on_message", "llm_tool", "on_llm_request", "on_llm_response",
                    "on_astrbot_loaded", "on_decorating_result", "after_message_sent",
                    "platform_adapter_type", "custom_filter")
    }
    _mk(
        "astrbot.api.all",
        **_decorator_aliases,
        Star=Star,
        Context=Context,
        register=register,
        filter=filter_obj,
        StarTools=StarTools,
        logger=_Logger(),
        AstrMessageEvent=AstrMessageEvent,
        MessageEventResult=MessageEventResult,
        MessageChain=MessageChain,
        AstrBotMessage=AstrBotMessage,
        EventMessageType=EventMessageType,
        AstrBotConfig=AstrBotConfig,
        Provider=ProviderStub,
        ProviderRequest=_Stub,
        ProviderResponse=_Stub,
        session_waiter=STUB,
        SessionController=STUB,
        Plain=Plain,
        Image=Image,
        Record=Record,
        Video=Video,
        At=At,
        Node=Node,
        Nodes=Nodes,
        Reply=Reply,
        BaseMessageComponent=BaseMessageComponent,
        __all__=_all_names,
    )
    _mk("astrbot.api.filter", filter=filter_obj, EventMessageType=EventMessageType)
    _mk("astrbot.api.provider", Provider=ProviderStub, ProviderRequest=_Stub)
    _mk(
        "astrbot.api.message_components",
        Plain=Plain, Image=Image, Record=Record, Video=Video, At=At, Node=Node, Nodes=Nodes, Reply=Reply, BaseMessageComponent=BaseMessageComponent,
    )
    core = _mk("astrbot.core")
    _mk("astrbot.core.star", Star=Star, Context=Context, register=register, filter=filter_obj)
    _mk("astrbot.core.star.filter", filter=filter_obj, EventMessageType=EventMessageType)
    _mk("astrbot.core.star.filter.event_message_type", EventMessageType=EventMessageType)
    _mk("astrbot.core.star.register", register=register)
    _mk("astrbot.core.provider", Provider=ProviderStub)
    _mk("astrbot.core.utils.session_waiter", session_waiter=STUB, SessionController=STUB)
    # 简单兜底：`import astrbot.xxx` 的未知子模块自动得到 permissive module
    import importlib.abc

    class _AstrbotFinder(importlib.abc.MetaPathFinder):
        def find_spec(self, fullname, path=None, target=None):
            if fullname == "astrbot" or fullname.startswith("astrbot."):
                if fullname in sys.modules:
                    return None
                spec = importlib.machinery.ModuleSpec(fullname, None, is_package=True)
                spec.loader = _StubModuleLoader(fullname)
                return spec
            return None

    class _StubModuleLoader(importlib.abc.Loader):
        def __init__(self, fullname):
            self._fullname = fullname

        def create_module(self, spec):
            mod = _PermissiveModule(self._fullname)
            mod.__path__ = []
            return mod

        def exec_module(self, module):
            pass

    if not any(isinstance(f, _AstrbotFinder) for f in sys.meta_path):
        sys.meta_path.insert(0, _AstrbotFinder())


class _Logger:
    def debug(self, *a, **k):
        _log("[plugin:debug]", *a)

    def info(self, *a, **k):
        _log("[plugin:info]", *a)

    def warning(self, *a, **k):
        _log("[plugin:warning]", *a)

    def error(self, *a, **k):
        _log("[plugin:error]", *a)

    def exception(self, *a, **k):
        _log("[plugin:error]", *a)


class Star:
    #: load_plugin 在实例化前填：插件目录名（AstrBot 里的 plugin name）。
    _plugin_name = ""

    def __init__(self, context: Context, config: AstrBotConfig | None = None):
        self.context = context
        if config is not None:
            self.config = config
        # 这两项在 AstrBot 里由宿主补，插件默认「一定有」。缺了就是
        # `AttributeError: 'X' object has no attribute 'data_dir'`，所以这里补上。
        if getattr(self, "name", None) in (None, ""):
            self.name = Star._plugin_name
        if getattr(self, "data_dir", None) is None:
            self.data_dir = StarTools.get_data_dir(Star._plugin_name or None)

    async def terminate(self):
        pass


# ---------------------------------------------------------------- plugin import

def _ensure_event_loop():
    """返回一个可用的 event loop；没有就建一个。

    插件在模块级就 `asyncio.get_event_loop()` **和** `asyncio.create_task()` 的
    很多。后者要求 loop **正在运行**，光 `set_event_loop` 不够（报
    `RuntimeError: no running event loop`），所以加载时要把它塞进 loop 里跑。
    """
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        pass
    try:
        loop = asyncio.get_event_loop_policy().get_event_loop()
        if loop.is_closed():
            raise RuntimeError("closed loop")
        return loop
    except Exception:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        return loop


def _exec_in_loop(loop, fn, *args):
    """在 loop 里跑一段同步代码。

    `run_until_complete` 会让线程进入「有 running loop」状态，插件模块级调
    `asyncio.create_task` 才不炸。已经在一个 loop 里（异步调用方）时不能嵌套
    run_until_complete，直接同步执行——那种情况下 running loop 本来就存在。
    """
    async def _runner():
        return fn(*args)

    try:
        return loop.run_until_complete(_runner())
    except RuntimeError as e:
        if "already running" not in str(e):
            raise
        return fn(*args)


def load_plugin(root: str):
    main_py = os.path.join(root, "main.py")
    if not os.path.exists(main_py):
        raise BridgeError(f"插件目录里没有 main.py: {root}")

    loop = _ensure_event_loop()
    # Star 基类用它填 self.name / self.data_dir（AstrBot 用插件目录名当 plugin name）。
    Star._plugin_name = os.path.basename(os.path.abspath(root))

    pkg = "laji_astrbot_plugin"
    if pkg not in sys.modules:
        # `submodule_search_locations` 必须给：只设 `module.__path__` 不会改
        # `__package__`，插件里 `from .helper import x` 就会报
        # "attempted relative import with no known parent package"。
        spec = importlib.util.spec_from_file_location(pkg, main_py, submodule_search_locations=[root])
        if spec is None:
            raise BridgeError(f"无法加载 {main_py}")
        module = importlib.util.module_from_spec(spec)
        module.__path__ = [root]  # 相对 import（from .xxx import yyy）可用
        sys.modules[pkg] = module
        try:
            _exec_in_loop(loop, spec.loader.exec_module, module)
        except ImportError as e:
            raise BridgeError(f"插件依赖缺失（import 失败）：{e}") from e
        except SyntaxError as e:
            raise BridgeError(f"main.py 语法错误：{e}") from e

    HANDLERS_NO_EVENTS = [h for h in HANDLERS if h.kind not in ("command", "llm_tool")]

    classes = list(_REGISTERED_CLASSES)
    if not classes:
        # 没写 @register 的老插件：扫模块里 Star 子类
        mod = sys.modules[pkg]
        for attr in vars(mod).values():
            if inspect.isclass(attr) and issubclass(attr, Star) and attr is not Star:
                classes.append(attr)

    instances = []
    ctx = Context(root)
    for cls in classes:
        # 构造函数里 `asyncio.create_task(self._monitor_loop())` 的插件不少：
        # 实例化同样要发生在 running loop 里，否则就是 no running event loop。
        try:
            instances.append(_exec_in_loop(loop, cls, ctx))
        except TypeError:
            instances.append(_exec_in_loop(loop, cls, ctx, AstrBotConfig()))
        except Exception as e:  # 构造函数自己炸了也要说清楚
            raise BridgeError(f"{cls.__name__} 初始化失败：{e}") from e

    # handler 绑定到实例（多个类时按名字找得到就算绑定成功）
    tools = []
    seen: set[str] = set()
    for h in HANDLERS:
        if h.kind not in ("command", "llm_tool"):
            continue
        bound = None
        for inst in instances:
            candidate = getattr(inst, h.func.__name__, None)
            if callable(candidate):
                bound = candidate
                break
        if bound is None:
            continue
        name = h.name
        base = name
        n = 2
        while name in seen:
            name = f"{base}_{n}"
            n += 1
        seen.add(name)
        schema = h.schema if (h.schema and h.schema.get("properties")) else {
            "type": "object",
            "properties": {"text": {"type": "string", "description": "命令参数或消息文本"}},
        }
        tools.append(
            {
                "name": name,
                "description": h.description or f"{h.kind} handler {name}",
                "inputSchema": schema,
                "_handler": bound,
                "_kind": h.kind,
            }
        )

    if not tools:
        if HANDLERS_NO_EVENTS:
            raise BridgeError("插件只注册了事件类 handler（@filter.on_message 等），桥不接管消息流，没有可暴露的工具")
        raise BridgeError("插件加载成功，但没有注册任何 @filter.command / @filter.llm_tool handler")
    return tools


# ---------------------------------------------------------------- handler invocation

async def call_tool(tools: list[dict], name: str, args: dict) -> tuple[str, bool]:
    tool = next((t for t in tools if t["name"] == name), None)
    if tool is None:
        return f"unknown tool: {name}", True
    handler = tool["_handler"]
    event = AstrMessageEvent(str(args.get("text", "")))
    try:
        if tool["_kind"] == "llm_tool":
            kwargs = {k: v for k, v in (args or {}).items() if k != "text"}
            result = handler(**kwargs)
        else:
            result = handler(event)
        parts: list[str] = []
        if inspect.isasyncgen(result):
            async for item in result:
                text = result_text(item)
                if text:
                    parts.append(text)
        elif inspect.isawaitable(result):
            item = await result
            if inspect.isasyncgen(item):
                async for sub in item:
                    text = result_text(sub)
                    if text:
                        parts.append(text)
            else:
                text = result_text(item)
                if text:
                    parts.append(text)
        elif isinstance(result, (list, tuple)) and not hasattr(result, "chain"):
            for item in result:
                text = result_text(item)
                if text:
                    parts.append(text)
        else:
            text = result_text(result)
            if text:
                parts.append(text)
        return ("\n".join(parts).strip() or "(handler 没有产出文本)", False)
    except BridgeError as e:
        return str(e), True
    except TypeError as e:
        # 入参对不上：把签名给出来，别只给一句 TypeError
        try:
            sig = str(inspect.signature(handler))
        except (TypeError, ValueError):
            sig = "(?)"
        return f"参数不匹配（handler 签名 {sig}）：{e}", True
    except Exception as e:
        return f"{type(e).__name__}: {e}", True


def public_tools(tools: list[dict]) -> list[dict]:
    return [
        {"name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"]}
        for t in tools
    ]


# ---------------------------------------------------------------- modes

def run_list(root: str) -> int:
    try:
        tools = load_plugin(root)
        print(json.dumps({"ok": True, "tools": public_tools(tools), "metadata": METADATA}, ensure_ascii=False))
        return 0
    except BridgeError as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 1
    except Exception as e:
        tail = traceback.format_exc().strip().splitlines()[-3:]
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}", "trace": "\n".join(tail)}, ensure_ascii=False))
        return 1


async def _serve_loop(root: str) -> None:
    tools = load_plugin(root)
    server_name = re.sub(r"[^A-Za-z0-9_-]+", "-", METADATA.get("name") or "astrbot-bridge")[:48] or "astrbot-bridge"
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            _log(f"[astrbot-bridge] 收到非 JSON 行，忽略: {raw[:120]}")
            continue
        method = msg.get("method", "")
        msg_id = msg.get("id")
        if method == "initialize":
            reply = {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "protocolVersion": (msg.get("params") or {}).get("protocolVersion", "2024-11-05"),
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": server_name, "version": "1.0.0"},
                },
            }
        elif method == "ping":
            reply = {"jsonrpc": "2.0", "id": msg_id, "result": {}}
        elif method == "tools/list":
            reply = {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": public_tools(tools)}}
        elif method == "tools/call":
            params = msg.get("params") or {}
            text, is_error = await call_tool(tools, params.get("name", ""), params.get("arguments") or {})
            reply = {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"content": [{"type": "text", "text": text}], "isError": is_error},
            }
        elif method.startswith("notifications/"):
            continue
        else:
            if msg_id is not None:
                reply = {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"method not found: {method}"}}
            else:
                continue
        print(json.dumps(reply, ensure_ascii=False), flush=True)


def run_serve(root: str) -> int:
    try:
        asyncio.run(_serve_loop(root))
        return 0
    except BridgeError as e:
        _log(f"[astrbot-bridge] {e}")
        return 1


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="AstrBot plugin bridge (stdio MCP)")
    parser.add_argument("--root", required=True, help="插件目录（含 main.py）")
    parser.add_argument("--list", action="store_true", help="打印注册到的 handler 清单（JSON）后退出")
    args = parser.parse_args()
    root = os.path.abspath(args.root)
    install_astrbot_stubs(root)
    if args.list:
        return run_list(root)
    return run_serve(root)


if __name__ == "__main__":
    sys.exit(main())
