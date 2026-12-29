"""Exact local shortcuts. No network requests, file reads or shell execution."""

from __future__ import annotations

import re
from datetime import datetime, timedelta
from urllib.parse import urlencode

from service.errors import VelaError
from service.http_utils import validate_http_url

# These identifiers are resolved by FileManager on the client. Never accept a path.
FOLDERS = {
    "downloads": ("下载", "下载项", "downloads"),
    "desktop": ("桌面", "desktop"),
    "documents": ("文稿", "文档", "documents"),
    "pictures": ("图片", "pictures"),
    "movies": ("影片", "视频", "movies"),
    "music": ("音乐", "music"),
    "applications": ("应用程序", "applications"),
}

EDIT_KEYS = {
    "全选": "cmd+a", "全选文字": "cmd+a", "select all": "cmd+a",
    "复制": "cmd+c", "复制选中内容": "cmd+c", "复制选中的文字": "cmd+c",
    "复制选中的文本": "cmd+c", "copy": "cmd+c",
    "粘贴": "cmd+v", "粘贴剪贴板内容": "cmd+v", "paste": "cmd+v",
    "撤销": "cmd+z", "撤销上一步": "cmd+z", "undo": "cmd+z",
    "重做": "cmd+shift+z", "redo": "cmd+shift+z",
    "打开查找": "cmd+f", "页内查找": "cmd+f", "在页面中查找": "cmd+f",
    "新建标签页": "cmd+t", "重新加载页面": "cmd+r", "刷新页面": "cmd+r",
}

_SITES = {
    "百度": "https://www.baidu.com/", "谷歌": "https://www.google.com/",
    "google": "https://www.google.com/", "必应": "https://www.bing.com/",
    "bing": "https://www.bing.com/", "github": "https://github.com/",
    "哔哩哔哩": "https://www.bilibili.com/", "b站": "https://www.bilibili.com/",
}
_SEARCH = {
    "百度": ("https://www.baidu.com/s", "wd"),
    "谷歌": ("https://www.google.com/search", "q"),
    "必应": ("https://www.bing.com/search", "q"),
    "github": ("https://github.com/search", "q"),
    "哔哩哔哩": ("https://search.bilibili.com/all", "keyword"),
}
_BARE_URL = re.compile(
    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|cn|edu|gov|io|ai|dev|co|me|cc|tv|info|xyz|tech|site|cloud|uk|jp|de|fr|hk|tw)"
    r"(?::[0-9]{1,5})?(?:[/?#][^\s\\]*)?", re.I | re.ASCII
)


def local_clock(cmd: str, now: datetime | None = None) -> str | None:
    phrase = re.sub(r"\s+", "", cmd)
    phrase = re.sub(r"^(?:问一下|告诉我|问|查一下)", "", phrase)
    if re.fullmatch(r"(?:(?:现在|本地|当地|当前)?(?:是)?(?:几点(?:钟|几分)?|什么时间|时间是?多少)了?|(?:现在|当前|本地)时间)", phrase):
        return (now or datetime.now()).strftime("现在是 %H:%M。")
    match = re.fullmatch(
        r"(今天|明天|后天|昨天|前天)(?:是)?(?:几月几[号日]|几号|星期几|周几|礼拜几|什么日期|的?日期)"
        r"(?:[，,。？?]?(?:星期几|周几|礼拜几))?", phrase
    )
    if not match:
        return None
    label = match[1]
    delta = {"今天": 0, "明天": 1, "后天": 2, "昨天": -1, "前天": -2}[label]
    day = (now or datetime.now()).date() + timedelta(days=delta)
    return f"{label}是{day.year}年{day.month}月{day.day}日，星期{'一二三四五六日'[day.weekday()]}。"


def known_folder(target: str) -> str | None:
    value = target.casefold().strip()
    name = re.sub(r"\s*(?:文件夹|目录| folder)$", "", value)
    # Bare “音乐” and “music” refer to the Music application.
    if name == value and name in FOLDERS["music"]:
        return None
    return next((key for key, aliases in FOLDERS.items() if name in aliases), None)


def website(target: str) -> str | None:
    alias = _SITES.get(target.casefold())
    if alias:
        return alias
    if not _BARE_URL.fullmatch(target):
        return None
    try:
        return validate_http_url("https://" + target)
    except ValueError:
        return None


def web_search(cmd: str) -> tuple[str, str] | None:
    match = re.fullmatch(
        r"(?:用|使用|在|去|打开)\s*(百度|谷歌|Google|必应|Bing|GitHub|B站|哔哩哔哩)\s*"
        r"(?:上)?(?:搜索|搜一下|搜|查找)(?:一下)?[\s:：]*(.+)", cmd, re.I,
    )
    if not match:
        return None
    site, query = match[1].casefold(), match[2].strip()
    site = {"google": "谷歌", "bing": "必应", "b站": "哔哩哔哩"}.get(site, site)
    if len(query) >= 2 and (query[0], query[-1]) in (('"', '"'), ("“", "”"), ("「", "」")):
        query = query[1:-1].strip()
    if not query:
        raise VelaError("invalid_request", "请说出要搜索的关键词。", 400)
    base, field = _SEARCH[site]
    url = base + "?" + urlencode({field: query})
    if len(url) > 2048:
        raise VelaError("invalid_request", "搜索链接过长，请缩短关键词。", 400)
    return url, f"用{match[1]}搜索“{query}”"
