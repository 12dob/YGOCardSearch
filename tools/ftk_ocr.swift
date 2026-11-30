// FTK 视频拆解 —— 批量 OCR（macOS Vision）
// 用法: ftk_ocr <img1> [img2 ...]  → 输出 JSON 数组，每项 {file, lines:[{text,conf,x,y,w,h}]}
import Foundation
import Vision
import AppKit

func ocr(_ path: String) -> [String: Any] {
    guard let img = NSImage(contentsOfFile: path),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return ["file": path, "error": "load"]
    }
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["zh-Hans", "en-US"]
    req.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do { try handler.perform([req]) } catch { return ["file": path, "error": "perform"] }

    var lines: [[String: Any]] = []
    for obs in (req.results ?? []) {
        guard let c = obs.topCandidates(1).first else { continue }
        let bb = obs.boundingBox
        lines.append([
            "text": c.string,
            "conf": Double(c.confidence),
            "x": Double(bb.origin.x),
            "y": Double(bb.origin.y),
            "w": Double(bb.size.width),
            "h": Double(bb.size.height),
        ])
    }
    return ["file": path, "lines": lines]
}

var out: [[String: Any]] = []
for p in CommandLine.arguments.dropFirst() {
    out.append(ocr(p))
}
let data = try! JSONSerialization.data(withJSONObject: out, options: [])
FileHandle.standardOutput.write(data)
