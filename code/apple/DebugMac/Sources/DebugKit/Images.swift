import Foundation
import ImageIO
import CoreGraphics
import UniformTypeIdentifiers

/// 截图统一：JPEG 质量 70、长边 1280，w / h 记原始分辨率（员工的坐标按原始分辨率，这边不换算）
public enum Images {
    public static func shot(fromImageData d: Data, maxSide: Int = 1280, quality: Double = 0.7, name: String = "s1.jpg") throws -> Shot {
        guard let src = CGImageSourceCreateWithData(d as CFData, nil) else { throw DebugError("截图不是图片", "SCREENSHOT") }
        let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] ?? [:]
        let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: min(maxSide, max(w, h, 1)),
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        guard let img = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { throw DebugError("截图缩不了", "SCREENSHOT") }
        return Shot(jpeg: try jpeg(img, quality: quality), w: w > 0 ? w : img.width, h: h > 0 ? h : img.height, name: name)
    }

    public static func jpeg(_ img: CGImage, quality: Double) throws -> Data {
        let out = NSMutableData()
        guard let dst = CGImageDestinationCreateWithData(out as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw DebugError("截图转不了 JPEG", "SCREENSHOT")
        }
        CGImageDestinationAddImage(dst, img, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(dst) else { throw DebugError("截图转不了 JPEG", "SCREENSHOT") }
        return out as Data
    }

    /// 图片的像素尺寸（不解码）
    public static func size(_ d: Data) -> (Int, Int)? {
        guard let src = CGImageSourceCreateWithData(d as CFData, nil),
              let p = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = (p[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let h = (p[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue else { return nil }
        return (w, h)
    }
}
