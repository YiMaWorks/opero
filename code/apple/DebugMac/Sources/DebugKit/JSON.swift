import Foundation

/// 协议里的 JSON 都是松散的（后台会加字段），统一用字典读，不认识的字段忽略。
public typealias JSONObject = [String: Any]

public extension Dictionary where Key == String, Value == Any {
    func str(_ k: String) -> String? {
        if let s = self[k] as? String { return s }
        if let n = self[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.stringValue }
        return nil
    }
    func num(_ k: String) -> Double? {
        if let n = self[k] as? NSNumber { return n.doubleValue }
        if let s = self[k] as? String { return Double(s) }
        return nil
    }
    func int(_ k: String) -> Int? { num(k).flatMap { $0.isFinite && abs($0) < 9e15 ? Int($0) : nil } }
    func bool(_ k: String) -> Bool? {
        if let b = self[k] as? Bool { return b }
        if let n = self[k] as? NSNumber { return n.intValue != 0 }
        if let s = self[k] as? String { return s == "true" || s == "1" }
        return nil
    }
    func obj(_ k: String) -> JSONObject? { self[k] as? JSONObject }
    func arr(_ k: String) -> [JSONObject] { self[k] as? [JSONObject] ?? [] }
    func strs(_ k: String) -> [String] { (self[k] as? [Any])?.compactMap { $0 as? String } ?? [] }
}

public enum JSON {
    /// 转 JSON。NaN、不认识的类型 JSONSerialization 会抛 ObjC 异常（try? 接不住），先检查
    public static func data(_ v: Any) -> Data {
        guard JSONSerialization.isValidJSONObject(v) else {
            if let o = v as? JSONObject { return data(sanitize(o)) }
            if let a = v as? [Any], JSONSerialization.isValidJSONObject(a.map(sanitizeValue)) { return (try? JSONSerialization.data(withJSONObject: a.map(sanitizeValue))) ?? Data("[]".utf8) }
            return Data("{}".utf8)
        }
        return (try? JSONSerialization.data(withJSONObject: v, options: [])) ?? Data("{}".utf8)
    }

    static func sanitize(_ o: JSONObject) -> JSONObject { o.mapValues(sanitizeValue) }

    /// 不能转 JSON 的值换掉：NaN / 无穷 → null，别的怪类型 → 字符串
    static func sanitizeValue(_ v: Any) -> Any {
        switch v {
        case let d as Double: return d.isFinite ? d : NSNull()
        case let f as Float: return f.isFinite ? f : NSNull()
        case is String, is NSNumber, is NSNull: return v
        case let o as JSONObject: return sanitize(o)
        case let a as [Any]: return a.map(sanitizeValue)
        default: return String(describing: v)
        }
    }
    public static func parse(_ d: Data) -> Any? {
        if d.isEmpty { return nil }
        return try? JSONSerialization.jsonObject(with: d, options: [.fragmentsAllowed])
    }
    public static func object(_ d: Data) -> JSONObject? { parse(d) as? JSONObject }
    public static func string(_ v: Any) -> String { String(decoding: data(v), as: UTF8.self) }
}

/// 毫秒时间戳（协议里的时间都是毫秒）
public func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
public func dateOf(ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }
