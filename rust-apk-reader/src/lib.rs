//! ygo-apk-reader: Read YGO Mobile APK card data.
//!
//! APK 是 ZIP 包，卡数据通常在 assets/ 下（JSON/SQLite/二进制）。
//! 本库扫描 APK 内 assets/ → 自动检测格式 → 解析 → 输出标准卡数据。
//!
//! 三种输出模式：
//! - JSON（serde 序列化，YGOCardSearch 直接吃）
//! - SQLite（写入 .db 供 YGOCardSearch 的 cards.cdb 导入）
//! - CSV（快速预览）

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};

// ── 标准卡数据结构（与 YGOCardSearch data/cards.json 的 rows 对齐）──

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Card {
    pub id: i64,
    pub name: String,
    #[serde(rename = "type")]
    pub card_type: i64,
    pub atk: i64,
    pub def_: i64,
    pub level: i64,
    pub scale: Option<i64>,
    pub race: i64,
    pub attr: i64,
    pub desc: String,
    pub has_img: bool,
    pub ot: i64,
    pub series: Vec<String>,
    pub cats: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct DeckCard {
    pub card_id: i64,
    pub count: i32,
}

#[derive(Debug, Serialize)]
pub struct Deck {
    pub name: String,
    pub main: Vec<DeckCard>,
    pub extra: Vec<DeckCard>,
    pub side: Vec<DeckCard>,
}

#[derive(Debug, Serialize)]
pub struct ReadResult {
    pub cards: Vec<Card>,
    pub decks: Vec<Deck>,
    pub source_files: Vec<String>,
    pub format: String,
    pub warnings: Vec<String>,
}

// ── APK（ZIP）读取 ──

/// Open APK and return all files under assets/ as (path, bytes).
pub fn read_apk_assets(apk_path: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let data = fs::read(apk_path)
        .map_err(|e| format!("无法打开 APK {}: {}", apk_path.display(), e))?;
    let entries = read_zip(&data)?;

    let mut assets = Vec::new();
    for entry in entries {
        if !entry.name.starts_with("assets/") {
            continue;
        }
        assets.push((entry.name, entry.data));
    }
    if assets.is_empty() {
        return Err(format!(
            "APK 内 assets/ 下无文件——卡数据可能在 classes.dex 或 res/raw/，\
             请用 apktool 反编译后再试",
        ));
    }
    Ok(assets)
}

// ── 纯 Rust ZIP 读取器（无 C 依赖，交叉编译友好）──

struct ZipEntry {
    name: String,
    data: Vec<u8>,
}

fn read_zip(data: &[u8]) -> Result<Vec<ZipEntry>, String> {
    let eocd_sig: [u8; 4] = [0x50, 0x4b, 0x05, 0x06];
    let search_len = data.len().min(65557);
    let mut eocd_pos = None;
    for i in (0..search_len.saturating_sub(4)).rev() {
        if data[i..i + 4] == eocd_sig {
            eocd_pos = Some(i);
            break;
        }
    }
    let eocd_pos = eocd_pos.ok_or("找不到 ZIP End of Central Directory")?;
    if eocd_pos + 22 > data.len() {
        return Err("EOCD 记录不完整".to_string());
    }
    let cd_entries = u16::from_le_bytes([data[eocd_pos + 10], data[eocd_pos + 11]]) as usize;
    let cd_offset = u32::from_le_bytes([
        data[eocd_pos + 16], data[eocd_pos + 17], data[eocd_pos + 18], data[eocd_pos + 19],
    ]) as usize;

    let mut entries = Vec::with_capacity(cd_entries);
    let mut pos = cd_offset;
    let cd_sig: [u8; 4] = [0x50, 0x4b, 0x01, 0x02];

    for _ in 0..cd_entries {
        if pos + 46 > data.len() || data[pos..pos + 4] != cd_sig {
            break;
        }
        let comp_method = u16::from_le_bytes([data[pos + 10], data[pos + 11]]);
        let comp_size = u32::from_le_bytes([
            data[pos + 20], data[pos + 21], data[pos + 22], data[pos + 23],
        ]) as usize;
        let uncomp_size = u32::from_le_bytes([
            data[pos + 24], data[pos + 25], data[pos + 26], data[pos + 27],
        ]) as usize;
        let name_len = u16::from_le_bytes([data[pos + 28], data[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([data[pos + 30], data[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([data[pos + 32], data[pos + 33]]) as usize;
        let local_offset = u32::from_le_bytes([
            data[pos + 42], data[pos + 43], data[pos + 44], data[pos + 45],
        ]) as usize;
        let name = String::from_utf8_lossy(&data[pos + 46..pos + 46 + name_len]).to_string();

        if local_offset + 30 > data.len() {
            pos += 46 + name_len + extra_len + comment_len;
            continue;
        }
        let lh_name_len = u16::from_le_bytes([
            data[local_offset + 26], data[local_offset + 27],
        ]) as usize;
        let lh_extra_len = u16::from_le_bytes([
            data[local_offset + 28], data[local_offset + 29],
        ]) as usize;
        let data_start = local_offset + 30 + lh_name_len + lh_extra_len;
        let comp_data = &data[data_start..data_start + comp_size];

        let file_data = match comp_method {
            0 => comp_data.to_vec(),
            8 => {
                use flate2::read::DeflateDecoder;
                use std::io::Read as _;
                let mut dec = DeflateDecoder::new(comp_data);
                let mut out = Vec::with_capacity(uncomp_size);
                dec.read_to_end(&mut out)
                    .map_err(|e| format!("DEFLATE 解压失败: {}", e))?;
                out
            }
            _ => {
                pos += 46 + name_len + extra_len + comment_len;
                continue;
            }
        };

        entries.push(ZipEntry { name, data: file_data });
        pos += 46 + name_len + extra_len + comment_len;
    }
    Ok(entries)
}

// ── 格式自动检测 ──

/// Detect card data format from file content.
pub fn detect_format(name: &str, data: &[u8]) -> FormatHint {
    let lower = name.to_lowercase();
    // SQLite: 文件头 "SQLite format 3\0"
    if data.starts_with(b"SQLite format 3\x00") {
        return FormatHint::Sqlite { path: name.to_string() };
    }
    // JSON: 尝试解析
    if lower.ends_with(".json") || lower.ends_with(".json5") {
        if serde_json::from_slice::<serde_json::Value>(data).is_ok() {
            return FormatHint::Json { path: name.to_string() };
        }
    }
    // 文本文件但非 JSON：可能是自定义格式
    if lower.ends_with(".txt") || lower.ends_with(".csv") || lower.ends_with(".dat") {
        return FormatHint::Text { path: name.to_string() };
    }
    // 未知二进制：可能是 protobuf 或自定义
    FormatHint::Binary { path: name.to_string() }
}

pub enum FormatHint {
    Json { path: String },
    Sqlite { path: String },
    Text { path: String },
    Binary { path: String },
}

// ── JSON 卡数据解析 ──

/// Parse a JSON array of card objects.
/// YGO Mobile 的 JSON 格式通常是 [{id, name, type, atk, def, level, ...}, ...]
/// 也兼容 YGOCardSearch 自己的 cards.json 格式（{meta, rows}）。
pub fn parse_json_cards(data: &[u8], source: &str) -> Result<Vec<Card>, String> {
    let v: serde_json::Value = serde_json::from_slice(data)
        .map_err(|e| format!("{} JSON 解析失败: {}", source, e))?;

    let cards: Vec<Card> = match &v {
        // YGOCardSearch 格式: {"meta":..., "rows":[[id,name,...],...]}
        serde_json::Value::Object(obj) if obj.contains_key("rows") => {
            parse_ygocs_rows(obj)
        }
        // 数组格式: [{...}, {...}]
        serde_json::Value::Array(arr) => {
            parse_json_array(arr).map_err(|e| format!("{} 数组解析失败: {}", source, e))?
        }
        // 单对象: {"cards": [...]}
        serde_json::Value::Object(obj) if obj.contains_key("cards") => {
            let arr = obj["cards"].as_array().ok_or("cards 不是数组")?;
            parse_json_array(arr).map_err(|e| format!("{} cards 解析失败: {}", source, e))?
        }
        _ => return Err(format!("{} JSON 结构无法识别（既非 rows 也非数组）", source)),
    };

    Ok(cards)
}

fn parse_ygocs_rows(obj: &serde_json::Map<String, serde_json::Value>) -> Vec<Card> {
    let rows = obj
        .get("rows")
        .and_then(|r| r.as_array())
        .cloned()
        .unwrap_or_default();

    rows.iter()
        .filter_map(|row| {
            let rv = row.as_array()?;
            let get = |idx: usize| -> serde_json::Value {
                rv.get(idx).cloned().unwrap_or(serde_json::Value::Null)
            };
            let get_str = |idx: usize| -> String {
                get(idx).as_str().unwrap_or("").to_string()
            };
            let get_i64 = |idx: usize| -> i64 {
                get(idx).as_i64().unwrap_or(0)
            };
            let get_opt_i64 = |idx: usize| -> Option<i64> {
                get(idx).as_i64()
            };
            let get_str_arr = |idx: usize| -> Vec<String> {
                get(idx)
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default()
            };

            Some(Card {
                id: get_i64(0),
                name: get_str(1),
                card_type: get_i64(2),
                atk: get_i64(3),
                def_: get_i64(4),
                level: get_i64(5),
                scale: get_opt_i64(6),
                race: get_i64(7),
                attr: get_i64(8),
                desc: get_str(9),
                has_img: get_i64(12) > 0,
                ot: get_i64(11),
                series: get_str_arr(12),
                cats: get_str_arr(13),
            })
        })
        .collect()
}

fn parse_json_array(arr: &[serde_json::Value]) -> Result<Vec<Card>, String> {
    arr.iter()
        .map(|item| {
            let obj = item.as_object().ok_or("卡不是对象")?;
            // 跳过 deck 对象（含 main/main_deck 的不是卡）
            if obj.contains_key("main") || obj.contains_key("main_deck") || obj.contains_key("decks") {
                return Err("deck 对象不是卡".to_string());
            }
            let get = |key: &str| -> serde_json::Value {
                obj.get(key).cloned().unwrap_or(serde_json::Value::Null)
            };
            let get_str = |key: &str| -> String {
                get(key).as_str().unwrap_or("").to_string()
            };
            let get_i64 = |key: &str| -> i64 {
                get(key).as_i64().unwrap_or_else(|| {
                    // 尝试从字符串解析数字
                    get(key)
                        .as_str()
                        .and_then(|s| s.parse::<i64>().ok())
                        .unwrap_or(0)
                })
            };
            let get_opt_i64 = |key: &str| -> Option<i64> { get(key).as_i64() };
            let get_str_arr = |key: &str| -> Vec<String> {
                get(key)
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default()
            };

            // 兼容多种字段名（YGO Mobile 可能是英文 key，YGOCardSearch 是缩写）
            let id = get_i64("id").max(get_i64("card_id").max(get_i64("cid")));
            let name = get_str("name").max(get_str("card_name")).max(get_str("n"));
            let card_type = get_i64("type").max(get_i64("card_type")).max(get_i64("t"));
            let atk = get_i64("atk").max(get_i64("attack")).max(get_i64("a"));
            let def_ = get_i64("def").max(get_i64("defense")).max(get_i64("d"));
            let level = get_i64("level").max(get_i64("rank")).max(get_i64("lv"));
            let scale = get_opt_i64("scale").or_else(|| get_opt_i64("link_rating"));
            let race = get_i64("race").max(get_i64("race_id")).max(get_i64("r"));
            let attr = get_i64("attr").max(get_i64("attribute")).max(get_i64("ar"));
            let mut desc = get_str("desc");
            for alt in ["description", "effect", "text"] {
                let s = get_str(alt);
                if s.len() > desc.len() { desc = s; }
            }
            let has_img = get_i64("has_img").max(get_i64("has_image")) > 0;
            let ot = get_i64("ot").max(get_i64("otc"));
            let mut cats = get_str_arr("cats");
            let tags = get_str_arr("tags");
            if tags.len() > cats.len() { cats = tags; }
            let series = get_str_arr("series");

            if id == 0 && name.is_empty() {
                return Err("卡缺少 id 和 name".to_string());
            }
            Ok(Card {
                id,
                name,
                card_type,
                atk,
                def_,
                level,
                scale,
                race,
                attr,
                desc,
                has_img,
                ot,
                series,
                cats,
            })
        })
        .collect()
}

// ── SQLite 卡数据解析 ──

/// Parse card data from a SQLite database (YGO Mobile 可能用 SQLite 存卡库)。
/// 自动探测表结构：找包含 id+name 列的表。
#[cfg(not(target_os = "android"))]
pub fn parse_sqlite_cards(
    data: &[u8],
    source: &str,
) -> Result<Vec<Card>, String> {
    // 写入临时文件（rusqlite 需要文件路径）
    let tmp_path = std::env::temp_dir().join(format!("ygo_apk_{}.db", std::process::id()));
    fs::write(&tmp_path, data)
        .map_err(|e| format!("写入临时 SQLite 失败: {}", e))?;

    let conn = rusqlite::Connection::open(&tmp_path)
        .map_err(|e| format!("打开 SQLite {} 失败: {}", source, e))?;

    // 找包含 id + name 列的表
    let mut card_table = String::new();
    let mut card_cols: Vec<String> = Vec::new();

    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .map_err(|e| format!("查询表失败: {}", e))?;

    let tables: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .map_err(|e| format!("读取表名失败: {}", e))?
        .filter_map(|r| r.ok())
        .collect();

    for table in &tables {
        let mut cols_stmt = conn
            .prepare(&format!("PRAGMA table_info({})", table))
            .map_err(|e| format!("读取 {} 列失败: {}", table, e))?;
        let cols: Vec<String> = cols_stmt
            .query_map([], |row| row.get(1))
            .map_err(|e| format!("读取列名失败: {}", e))?
            .filter_map(|r| r.ok())
            .collect();

        let has_id = cols.iter().any(|c| c.eq_ignore_ascii_case("id"));
        let has_name = cols.iter().any(|c| c.eq_ignore_ascii_case("name"));
        if has_id && has_name {
            card_table = table.clone();
            card_cols = cols;
            break;
        }
    }

    if card_table.is_empty() {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "SQLite {} 中找不到包含 id+name 列的表（扫描了 {} 张表）",
            source,
            tables.len()
        ));
    }

    // 读卡数据
    let sql = format!("SELECT * FROM {}", card_table);
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询 {} 失败: {}", card_table, e))?;

    let col_idx: HashMap<String, usize> = card_cols
        .iter()
        .enumerate()
        .map(|(i, c)| (c.clone(), i))
        .collect();

    let mut cards = Vec::new();
    // 用 query_map 但闭包内直接读成 owned 值（String/i64），避免 ValueRef 借用 row 的生命周期问题
    let rows = stmt
        .query_map([], |row| -> rusqlite::Result<Card> {
            let get_i64 = |key: &str| -> i64 {
                let idx = card_cols.iter().position(|c| c == key);
                match idx {
                    Some(i) => {
                        let val = row.get_ref(i).unwrap_or(rusqlite::types::ValueRef::Null);
                        match val {
                            rusqlite::types::ValueRef::Integer(v) => v,
                            rusqlite::types::ValueRef::Real(v) => v as i64,
                            rusqlite::types::ValueRef::Text(b) => {
                                String::from_utf8_lossy(b).parse::<i64>().unwrap_or(0)
                            }
                            _ => 0,
                        }
                    }
                    None => 0,
                }
            };
            let get_str = |key: &str| -> String {
                let idx = card_cols.iter().position(|c| c == key);
                match idx {
                    Some(i) => {
                        let val = row.get_ref(i).unwrap_or(rusqlite::types::ValueRef::Null);
                        match val {
                            rusqlite::types::ValueRef::Text(b) => String::from_utf8_lossy(b).to_string(),
                            _ => String::new(),
                        }
                    }
                    None => String::new(),
                }
            };
            let id = get_i64("id");
            let name = get_str("name");
            if id == 0 && name.is_empty() {
                // 返回一个占位卡，循环里跳过
                return Ok(Card { id: 0, name: String::new(), card_type: 0, atk: 0, def_: 0, level: 0, scale: None, race: 0, attr: 0, desc: String::new(), has_img: false, ot: 0, series: vec![], cats: vec![] });
            }
            Ok(Card {
                id,
                name,
                card_type: get_i64("type").max(get_i64("card_type")),
                atk: get_i64("atk").max(get_i64("attack")),
                def_: get_i64("def").max(get_i64("defense")),
                level: get_i64("level").max(get_i64("rank")),
                scale: None,
                race: get_i64("race").max(get_i64("race_id")),
                attr: get_i64("attr").max(get_i64("attribute")),
                desc: get_str("desc")
                    .max(get_str("description"))
                    .max(get_str("effect"))
                    .max(get_str("text")),
                has_img: get_i64("has_img").max(get_i64("has_image")) > 0,
                ot: get_i64("ot").max(get_i64("otc")),
                series: vec![],
                cats: vec![],
            })
        })
        .map_err(|e| format!("遍历卡失败: {}", e))?;

    for card in rows {
        let mut card = card.map_err(|e| format!("读取卡失败: {}", e))?;
        if card.id == 0 && card.name.is_empty() {
            continue;
        }
        cards.push(card);
    }

    let _ = fs::remove_file(&tmp_path);
    Ok(cards)
}

// ── 卡组数据解析 ──

/// Parse deck data from JSON (YGO Mobile deck format).
pub fn parse_decks_json(data: &[u8], source: &str) -> Result<Vec<Deck>, String> {
    let v: serde_json::Value = serde_json::from_slice(data)
        .map_err(|e| format!("{} deck JSON 解析失败: {}", source, e))?;

    let decks: Vec<Deck> = match &v {
        serde_json::Value::Array(arr) => parse_deck_array(arr)?,
        serde_json::Value::Object(obj) if obj.contains_key("decks") => {
            let arr = obj["decks"].as_array().ok_or("decks 不是数组")?;
            parse_deck_array(arr)?
        }
        serde_json::Value::Object(obj) => {
            // 单 deck 对象
            vec![parse_deck_object(obj)?]
        }
        _ => return Err(format!("{} deck JSON 结构无法识别", source)),
    };

    Ok(decks)
}

fn parse_deck_array(arr: &[serde_json::Value]) -> Result<Vec<Deck>, String> {
    arr.iter()
        .map(|item| {
            let obj = item.as_object().ok_or("deck 不是对象")?;
            parse_deck_object(obj)
        })
        .collect()
}

fn parse_deck_object(obj: &serde_json::Map<String, serde_json::Value>) -> Result<Deck, String> {
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("未命名")
        .to_string();

    let parse_zone = |key: &str| -> Vec<DeckCard> {
        obj.get(key)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let card_id = if let Some(id) = item.as_i64() {
                            id
                        } else if let Some(s) = item.as_str() {
                            s.parse::<i64>().ok()?
                        } else if let Some(o) = item.as_object() {
                            o.get("card_id")
                                .and_then(|v| v.as_i64())
                                .or_else(|| o.get("id").and_then(|v| v.as_i64()))?
                        } else {
                            return None;
                        };
                        let count = if let Some(o) = item.as_object() {
                            o.get("count")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(1) as i32
                        } else {
                            1
                        };
                        Some(DeckCard { card_id, count })
                    })
                    .collect()
            })
            .unwrap_or_default()
    };

    let merge_zone = |primary: &str, alt: &str| -> Vec<DeckCard> {
        let mut v = parse_zone(primary);
        let alt_v = parse_zone(alt);
        for c in alt_v {
            if let Some(existing) = v.iter_mut().find(|e| e.card_id == c.card_id) {
                existing.count = existing.count.max(c.count);
            } else {
                v.push(c);
            }
        }
        v
    };

    Ok(Deck {
        name,
        main: merge_zone("main", "main_deck"),
        extra: merge_zone("extra", "extra_deck"),
        side: merge_zone("side", "side_deck"),
    })
}

// ── 主入口：读 APK → 解析卡数据 ──

/// Read APK and extract all card/deck data.
pub fn read_apk(apk_path: &Path) -> Result<ReadResult, String> {
    let assets = read_apk_assets(apk_path)?;
    let mut cards: Vec<Card> = Vec::new();
    let mut decks: Vec<Deck> = Vec::new();
    let mut source_files = Vec::new();
    let mut format = String::new();
    let mut warnings = Vec::new();
    let mut seen_ids: HashMap<i64, usize> = HashMap::new();

    for (name, data) in &assets {
        let hint = detect_format(name, data);
        match hint {
            FormatHint::Json { path } => {
                source_files.push(path.clone());
                if format.is_empty() {
                    format = "JSON".to_string();
                }
                // 先试 deck（含 name/main/extra/side 的 JSON），再试卡
                // （deck JSON 也可能被 parse_json_cards 误解析成假卡）
                let looks_like_deck = match serde_json::from_slice::<serde_json::Value>(data) {
                    Ok(serde_json::Value::Object(obj)) => {
                        obj.contains_key("main") || obj.contains_key("main_deck")
                            || obj.contains_key("decks")
                    }
                    Ok(serde_json::Value::Array(arr)) => {
                        arr.iter().any(|item| {
                            item.as_object()
                                .map(|o| o.contains_key("main") || o.contains_key("main_deck"))
                                .unwrap_or(false)
                        })
                    }
                    _ => false,
                };
                if looks_like_deck {
                    match parse_decks_json(data, &path) {
                        Ok(new_decks) => {
                            decks.extend(new_decks);
                        }
                        Err(e) => {
                            warnings.push(format!("{} deck 解析失败: {}", path, e));
                        }
                    }
                    // deck JSON 也可能含卡数据，继续尝试解析卡
                }
                match parse_json_cards(data, &path) {
                    Ok(mut new_cards) => {
                        for c in &new_cards {
                            if c.id > 0 {
                                if let Some(&idx) = seen_ids.get(&c.id) {
                                    if c.desc.len() > cards[idx].desc.len() {
                                        cards[idx] = c.clone();
                                    }
                                    continue;
                                }
                                seen_ids.insert(c.id, cards.len());
                            }
                        }
                        cards.append(&mut new_cards);
                    }
                    Err(_) => {
                        if !looks_like_deck {
                            // 既非卡也非 deck，跳过
                        }
                    }
                }
            }
            FormatHint::Sqlite { path } => {
                #[cfg(not(target_os = "android"))]
                {
                source_files.push(path.clone());
                if format.is_empty() {
                    format = "SQLite".to_string();
                }
                match parse_sqlite_cards(data, &path) {
                    Ok(new_cards) => {
                        for c in &new_cards {
                            if c.id > 0 {
                                if let Some(&idx) = seen_ids.get(&c.id) {
                                    if c.desc.len() > cards[idx].desc.len() {
                                        cards[idx] = c.clone();
                                    }
                                    continue;
                                }
                                seen_ids.insert(c.id, cards.len());
                            }
                        }
                        cards.extend(new_cards);
                    }
                    Err(e) => warnings.push(format!("{}: {}", path, e)),
                }
                }
                #[cfg(target_os = "android")]
                {
                    warnings.push(format!("{}: Android 不支持 SQLite 解析，请用 JSON 格式", path));
                }
            }
            FormatHint::Text { path } => {
                // 文本可能是 ydk 格式或自定义
                let text = String::from_utf8_lossy(data);
                if text.contains("---deck") || text.contains(" Deck") {
                    warnings.push(format!("{} 疑似 ydk deck 格式，请手动导入", path));
                } else {
                    warnings.push(format!("{} 文本格式未自动解析", path));
                }
            }
            FormatHint::Binary { path } => {
                warnings.push(format!(
                    "{} 二进制格式（可能是 protobuf），需 apktool 反编译后手动解析",
                    path
                ));
            }
        }
    }

    if cards.is_empty() && decks.is_empty() {
        return Err(format!(
            "APK 中未提取到任何卡/卡组数据。assets/ 下的文件：{:?}\n\
             提示：如果卡数据在 classes.dex 中，需要先 apktool d {} 反编译",
            source_files,
            apk_path.display()
        ));
    }

    Ok(ReadResult {
        cards,
        decks,
        source_files,
        format,
        warnings,
    })
}

// ── 输出 ──

/// Write cards to YGOCardSearch-compatible JSON.
pub fn write_json(result: &ReadResult, out_path: &Path) -> Result<(), String> {
    let out = serde_json::json!({
        "meta": {
            "generated": 0,
            "cols": ["id","name","type","atk","def","level","scale","race","attr","desc","hasImg","ot","series","cats"],
            "source": "ygo_apk_reader",
            "format": result.format,
        },
        "rows": result.cards.iter().map(|c| {
            serde_json::json!([
                c.id, c.name, c.card_type, c.atk, c.def_, c.level,
                c.scale, c.race, c.attr, c.desc, c.has_img as i64, c.ot,
                c.series, c.cats
            ])
        }).collect::<Vec<_>>(),
    });
    fs::write(out_path, serde_json::to_vec_pretty(&out).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入 {} 失败: {}", out_path.display(), e))?;
    Ok(())
}

/// Write cards to SQLite (YGOCardSearch cards.cdb compatible).
/// 仅桌面端可用（Android 系统 SQLite 链接路径不同）。
#[cfg(not(target_os = "android"))]
pub fn write_sqlite(result: &ReadResult, out_path: &Path) -> Result<(), String> {
    let conn = rusqlite::Connection::open(out_path)
        .map_err(|e| format!("打开 {} 失败: {}", out_path.display(), e))?;

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS cards (
            id INTEGER PRIMARY KEY, name TEXT, type INTEGER, atk INTEGER,
            def INTEGER, level INTEGER, scale INTEGER, race INTEGER,
            attr INTEGER, desc TEXT, hasImg INTEGER, ot INTEGER,
            series TEXT, cats TEXT
        )",
    )
    .map_err(|e| format!("建表失败: {}", e))?;

    let tx = conn.unchecked_transaction().map_err(|e| format!("事务失败: {}", e))?;
    {
        let mut stmt = tx.prepare(
            "INSERT OR REPLACE INTO cards (id,name,type,atk,def,level,scale,race,attr,desc,hasImg,ot,series,cats)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        )
        .map_err(|e| format!("预处理失败: {}", e))?;

        for c in &result.cards {
            stmt.execute(rusqlite::params![
                c.id, c.name, c.card_type, c.atk, c.def_, c.level,
                c.scale, c.race, c.attr, c.desc, c.has_img as i64, c.ot,
                c.series.join(","), c.cats.join(",")
            ])
            .map_err(|e| format!("插入失败 id={}: {}", c.id, e))?;
        }
    }
    tx.commit().map_err(|e| format!("提交失败: {}", e))?;

    Ok(())
}

/// Write to CSV (quick preview).
pub fn write_csv(result: &ReadResult, out_path: &Path) -> Result<(), String> {
    use std::io::Write;
    let mut f = fs::File::create(out_path)
        .map_err(|e| format!("创建 {} 失败: {}", out_path.display(), e))?;
    writeln!(f, "id,name,type,atk,def,level,race,attr,desc")
        .map_err(|e| e.to_string())?;
    for c in &result.cards {
        let desc = c.desc.replace('\n', " ").replace('"', "\"\"");
        writeln!(
            f,
            "{},{},{},{},{},{},{},{},\"{}\"",
            c.id, c.name, c.card_type, c.atk, c.def_, c.level, c.race, c.attr, desc
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── JNI 绑定（Android 调用）──

/// Android JNI: read APK and return JSON string.
/// Java: System.loadLibrary("ygo_apk_reader");
///        String json = YgoApkReader.nativeReadApk(String apkPath);
///
/// Android 端调用：用 FFI 接收 jstring，转成 Rust String 后调 read_apk。
/// 返回 jstring（JSON 字符串）。
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_ygo_YgoApkReader_nativeReadApk(
    env: *mut u8,  // JNIEnv* (FFI 原始指针)
    _class: *mut u8, // jobject
    apk_path_ptr: *const u8, // jstring (UTF-8 指针)
) -> *mut u8 {
    // 极简 FFI 实现：接收 C 字符串路径，调 read_apk，返回 JSON 字符串指针
    // 完整 JNI 实现需要 jni crate，这里用 raw FFI 避免依赖
    use std::ffi::CStr;
    use std::os::raw::c_char;

    let apk_path_cstr = unsafe { CStr::from_ptr(apk_path_ptr as *const c_char) };
    let apk_path = apk_path_cstr.to_string_lossy().to_string();
    let path = std::path::Path::new(&apk_path);

    match read_apk(path) {
        Ok(result) => {
            let json = serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string());
            // 调用方负责释放此内存（Java 端 NewStringUTF）
            let boxed = json.into_bytes();
            let ptr = boxed.as_ptr() as *mut u8;
            std::mem::forget(boxed); // 防止 Drop 释放
            ptr
        }
        Err(e) => {
            let json = format!("{{\"error\": \"{}\"}}", e);
            let boxed = json.into_bytes();
            let ptr = boxed.as_ptr() as *mut u8;
            std::mem::forget(boxed);
            ptr
        }
    }
}
