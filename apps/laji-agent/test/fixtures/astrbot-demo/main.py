from astrbot.api.event import filter, AstrMessageEvent, MessageEventResult
from astrbot.api.star import Context, Star, register
from astrbot.api import logger


@register("laji_demo_bridge", "Laji", "桥自测用的最小 AstrBot 插件", "0.1.0", "https://example.com/laji/astrbot-demo")
class DemoPlugin(Star):
    def __init__(self, context: Context):
        super().__init__(context)
        logger.info("demo plugin initialized")
        self.echo_count = 0

    @filter.command("echo")
    async def echo(self, event: AstrMessageEvent):
        """把收到的文本原样回一遍。"""
        self.echo_count += 1
        yield event.plain_result(f"echo#{self.echo_count}: {event.message_str.strip()}")

    @filter.command("状态")
    async def status(self, event: AstrMessageEvent):
        """报告当前状态。"""
        yield event.plain_result(f"已回显 {self.echo_count} 次")

    @filter.llm_tool(name="get_weather", desc="查询一个城市的天气")
    async def get_weather(self, city: str, date: str = "今天"):
        """返回固定天气文本。"""
        return f"{date} {city} 晴，25 度"
