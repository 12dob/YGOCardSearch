//! ygo-apk-reader CLI: Read YGO Mobile APK card data.
//!
//! 用法:
//!   ygo-apk-reader <apk路径> [--json <输出>] [--sqlite <输出>] [--csv <输出>]
//!
//! 示例:
//!   ygo-apk-reader /path/to/ygo.apk --json cards.json
//!   ygo-apk-reader /path/to/ygo.apk --sqlite cards.db
//!   ygo-apk-reader /path/to/ygo.apk --csv cards.csv

use std::path::PathBuf;
use ygo_apk_reader as apk;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("用法: ygo-apk-reader <apk路径> [--json <输出>] [--sqlite <输出>] [--csv <输出>]");
        eprintln!("");
        eprintln!("读取 YGO Mobile APK 内的卡数据，输出为:");
        eprintln!("  --json    YGOCardSearch 兼容 JSON (data/cards.json 格式)");
        eprintln!("  --sqlite  SQLite 卡库 (YGOCardSearch cards.cdb 兼容)");
        eprintln!("  --csv     CSV 快速预览");
        eprintln!("");
        eprintln!("可同时指定多个输出格式。");
        std::process::exit(1);
    }

    let apk_path = PathBuf::from(&args[1]);
    let mut json_out: Option<PathBuf> = None;
    let mut sqlite_out: Option<PathBuf> = None;
    let mut csv_out: Option<PathBuf> = None;

    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_out = Some(PathBuf::from(args.get(i + 1).expect("--json 需要输出路径")));
                i += 2;
            }
            "--sqlite" => {
                sqlite_out = Some(PathBuf::from(args.get(i + 1).expect("--sqlite 需要输出路径")));
                i += 2;
            }
            "--csv" => {
                csv_out = Some(PathBuf::from(args.get(i + 1).expect("--csv 需要输出路径")));
                i += 2;
            }
            _ => {
                eprintln!("未知参数: {}", args[i]);
                std::process::exit(1);
            }
        }
    }

    eprintln!("读取 APK: {}", apk_path.display());
    let result = match apk::read_apk(&apk_path) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("错误: {}", e);
            std::process::exit(1);
        }
    };

    eprintln!(
        "提取完成: {} 张卡, {} 个卡组, 格式={}, 来源={:?}",
        result.cards.len(),
        result.decks.len(),
        result.format,
        result.source_files
    );

    for w in &result.warnings {
        eprintln!("  ⚠ {}", w);
    }

    if let Some(ref p) = json_out {
        apk::write_json(&result, &p).unwrap_or_else(|e| {
            eprintln!("写入 JSON 失败: {}", e);
            std::process::exit(1);
        });
        eprintln!("JSON → {}", p.display());
    }
    if let Some(ref p) = sqlite_out {
        apk::write_sqlite(&result, &p).unwrap_or_else(|e| {
            eprintln!("写入 SQLite 失败: {}", e);
            std::process::exit(1);
        });
        eprintln!("SQLite → {}", p.display());
    }
    if let Some(ref p) = csv_out {
        apk::write_csv(&result, &p).unwrap_or_else(|e| {
            eprintln!("写入 CSV 失败: {}", e);
            std::process::exit(1);
        });
        eprintln!("CSV → {}", p.display());
    }

    if json_out.is_none() && sqlite_out.is_none() && csv_out.is_none() {
        // 无输出参数时打印 JSON 到 stdout
        let json = serde_json::to_string_pretty(&serde_json::json!({
            "meta": {
                "format": result.format,
                "source_files": result.source_files,
                "warnings": result.warnings,
            },
            "cards": result.cards,
            "decks": result.decks,
        }))
        .unwrap();
        println!("{}", json);
    }

    eprintln!("完成 ✓");
}
