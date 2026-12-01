// Reads text from an image with the macOS Vision framework and prints JSON:
// [{"t": "3101", "x": 0.41, "y": 0.52, "w": 0.03, "h": 0.01}] with x/y the box centre, origin top-left, 0..1.
// Usage: swift tools/ocr.swift image.png   (used by prepare.py for plans whose room numbers are not text)
import Foundation
import Vision
import AppKit

let path = CommandLine.arguments[1]
guard let img = NSImage(contentsOfFile: path), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    FileHandle.standardError.write("cannot read \(path)\n".data(using: .utf8)!); exit(1)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false   // room numbers are not words
req.minimumTextHeight = 0.004
try VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
var out: [[String: Any]] = []
for o in req.results ?? [] {
    guard let c = o.topCandidates(1).first else { continue }
    let b = o.boundingBox
    out.append(["t": c.string, "x": b.midX, "y": 1 - b.midY, "w": b.width, "h": b.height, "c": c.confidence])
}
print(String(data: try JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
