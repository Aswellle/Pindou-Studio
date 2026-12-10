# 真实照片 Golden 语料来源与授权

共 11 张素材：10 张 **CC0 1.0** + 1 张 **Public Domain**，均允许复制、修改与再分发。下表记录作者与来源页，便于追溯。

处理方式：照片长边缩到 ≤1024 px 后重编码为 JPEG（quality 85），同时去掉 EXIF 等元数据；未做裁切、调色或合成。透明背景的蜗牛保留原始 PNG 与 Alpha。`manifest.json` 里的 `sha256` 对应本目录内最终文件，替换素材时必须同时更新摘要。

| 文件 | 题材 | 作者 | 来源 | 许可 | 基线 mean ΔE00（五风格最高） |
|---|---|---|---|---|---|
| `portraits/01-portrait-warm.jpg` | 暖肤色人像近景 | Matt Moloney | [StockSnap](https://stocksnap.io/photo/smiling-woman-W6GFOSFAXA) | CC0 1.0 | 8.36 |
| `portraits/02-portrait-fair.jpg` | 浅肤色 / 低对比人像 | Dmitriy Goncharov | [StockSnap](https://stocksnap.io/photo/portrait-girl-HXVDSUJRUU) | CC0 1.0 | 10.54 |
| `portraits/03-portrait-medium.jpg` | 中等肤色、侧光人像 | Matt Moloney | [StockSnap](https://stocksnap.io/photo/man-portrait-ZTNVVRFBWS) | CC0 1.0 | 8.62 |
| `animals/04-animal-fur.jpg` | 动物毛发纹理 | Nilo Velez | [WordPress Photo Directory](https://wordpress.org/photos/photo/68567eadb4/) | CC0 1.0 | 8.02 |
| `landscapes/05-landscape-lake.jpg` | 风景（高饱和、天空渐变） | Francois Thibaud | [WordPress Photo Directory](https://wordpress.org/photos/photo/258666032f/) | CC0 1.0 | 10.22 |
| `landscapes/06-landscape-soft.jpg` | 风景（低对比、薄雾） | Laxman Bhattarai | [WordPress Photo Directory](https://wordpress.org/photos/photo/2356a22d60/) | CC0 1.0 | 8.78 |
| `still-life/07-still-life-tulips.jpg` | 静物（窗边郁金香） | Kelly Ishmael | [StockSnap](https://stocksnap.io/photo/flower-vase-VMRKBKSM2Q) | CC0 1.0 | 9.58 |
| `signs/08-sign-lettering.jpg` | 硬边文字 / 霓虹招牌 | Nilo Velez | [WordPress Photo Directory](https://wordpress.org/photos/photo/52268342a5/) | CC0 1.0 | 10.10 |
| `night/09-night-city.jpg` | 夜景（暗部、灯光轨迹） | Topher | [WordPress Photo Directory](https://wordpress.org/photos/photo/98268f23ce/) | CC0 1.0 | 10.02 |
| `objects/10-object-plain.jpg` | 纯色背景主体（背景分离） | appealdahal | [WordPress Photo Directory](https://wordpress.org/photos/photo/30069780f0/) | CC0 1.0 | 5.80 |
| `sprites/11-snail-alpha.png` | 透明背景真实照片（Alpha 取景） | Nhandara guaricana Giacomo Clausi | [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Snail_(transparent).png) | Public Domain | 12.07 |

基线为 2026-12-07 在 57 网格、Perler 色卡下的实测值。manifest 里的误差阈值在基线上留约 15%–30% 余量，用于拦截明显回归，不代表质量认证阈值。有意调整算法或风格参数后，先人工复核输出，再同步更新基线与阈值。

说明：

- StockSnap 的许可条款是 CC0 1.0；站点受 Cloudflare 保护，无法在脚本里直接抓取许可页，许可信息取自 Openverse 的 CC0 元数据与 StockSnap 的公开许可声明。
- WordPress Photo Directory 要求投稿者以 CC0 提交，照片详情页会给出 CC0 署名文本。
- `sprites/11-snail-alpha.png` 是 Wikimedia Commons 的公有领域照片（640×480，约 34% 像素不透明），保留原始 Alpha；它同时覆盖透明边界、Sprite 取景与空白格统计。
