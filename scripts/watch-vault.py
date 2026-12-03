#!/usr/bin/env python3
"""
Green & Umin Web - 本機 Vault 自動監聽與雲端自動同步腳本（Cloudflare D1 / Worker 版）
功能：
1. 監聽本機目錄下的所有 .md 檔案（故事主線與設定筆記）。
2. 當檔案在 Obsidian 存檔時，自動比對內容雜湊，若有實質變更則自動上傳至 Cloudflare Worker + D1。
3. 支援定期以極輕量 /api/meta 偵測雲端是否有新進度（只抓 metadata，不下載全文）。
"""

import os
import sys
import time
import json
import hashlib
import datetime
import urllib.request
import urllib.error

WORKER_URL = os.environ.get("WORKER_URL", "https://greenumin.aiuanyu.workers.dev").rstrip("/")
ROOM_SECRET = os.environ.get("ROOM_SECRET", "").strip()
DEFAULT_VAULT_DIR = os.path.expanduser("~/NAS/Obsidian/Main/創作/fiction/Green & Umin")
VAULT_DIR = os.environ.get("VAULT_DIR", DEFAULT_VAULT_DIR)
AUTHOR_NAME = os.environ.get("AUTHOR_NAME", "阿爸")
CHECK_INTERVAL = float(os.environ.get("CHECK_INTERVAL", "2.0"))
CLOUD_CHECK_INTERVAL = float(os.environ.get("CLOUD_CHECK_INTERVAL", "60.0"))


def compute_hash(text: str) -> str:
    norm = text.replace("\r\n", "\n").strip()
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


def http_json_request(url: str, method: str = "GET", data: dict = None, headers: dict = None):
    req_headers = {
        "Content-Type": "application/json",
        "User-Agent": "green-umin-watch-vault/2.0",
    }
    if ROOM_SECRET:
        req_headers["X-Room-Secret"] = ROOM_SECRET
    if headers:
        req_headers.update(headers)
    body = json.dumps(data).encode("utf-8") if data is not None else None
    req = urllib.request.Request(url, data=body, method=method, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            content = resp.read().decode("utf-8")
            return json.loads(content) if content else None
    except urllib.error.HTTPError as e:
        err_msg = e.read().decode("utf-8", errors="ignore")
        raise RuntimeError(f"HTTP {e.code}: {err_msg}")


def upload_file_to_cloud(filename: str, content: str, author: str = AUTHOR_NAME, base_hash: str = ""):
    endpoint = f"{WORKER_URL}/api/draft"
    payload = {
        "id": filename,
        "content": content,
        "author": author,
        "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "base_hash": base_hash,
    }
    return http_json_request(endpoint, method="POST", data=payload)


def fetch_cloud_meta():
    """只抓取各檔案的 metadata (id, author, updated_at, content_hash)，不下載大檔 content"""
    endpoint = f"{WORKER_URL}/api/meta"
    resp = http_json_request(endpoint, method="GET") or {}
    rows = resp.get("files") or []
    return {
        r["id"]: {
            "author": r.get("author", ""),
            "updated_at": r.get("updated_at", ""),
            "content_hash": r.get("content_hash", ""),
        }
        for r in rows
        if isinstance(r, dict) and r.get("id")
    }


def main():
    vault_path = os.path.abspath(VAULT_DIR)
    if not os.path.exists(vault_path):
        print(f"❌ 錯誤：找不到監聽目錄：{vault_path}", file=sys.stderr)
        sys.exit(1)

    print("=" * 60)
    print("🌲 綠光與流求 Web 共筆 - 本機 Vault 自動同步監聽器 (D1 版)")
    print(f"🌐 雲端端點: {WORKER_URL}")
    print(f"📁 監聽目錄: {vault_path}")
    print(f"👤 同步身分: {AUTHOR_NAME}")
    print(f"⏱️ 本機輪詢: 每 {CHECK_INTERVAL} 秒 ｜ 雲端檢查: 每 {CLOUD_CHECK_INTERVAL} 秒")
    print("=" * 60)

    local_state = {}

    for fname in os.listdir(vault_path):
        if fname.endswith(".md") and not fname.startswith("."):
            fpath = os.path.join(vault_path, fname)
            try:
                mtime = os.path.getmtime(fpath)
                with open(fpath, "r", encoding="utf-8") as f:
                    content = f.read()
                local_state[fname] = {"mtime": mtime, "hash": compute_hash(content)}
            except Exception as e:
                print(f"⚠️ 讀取 {fname} 失敗: {e}")

    print(f"✅ 初始掃描完成，已追蹤 {len(local_state)} 個 Markdown 檔案。進入持續監聽模式...\n")

    cloud_check_ticks = 0
    cloud_check_threshold = max(1, int(CLOUD_CHECK_INTERVAL / CHECK_INTERVAL))
    known_cloud_hashes = {}
    try:
        for cid, cinfo in fetch_cloud_meta().items():
            if cinfo.get("content_hash"):
                known_cloud_hashes[cid] = cinfo["content_hash"]
    except Exception:
        pass

    while True:
        try:
            time.sleep(CHECK_INTERVAL)
            cloud_check_ticks += 1

            current_files = [f for f in os.listdir(vault_path) if f.endswith(".md") and not f.startswith(".")]

            for fname in current_files:
                fpath = os.path.join(vault_path, fname)
                try:
                    mtime = os.path.getmtime(fpath)
                except OSError:
                    continue

                prev = local_state.get(fname)
                if prev is None or mtime != prev["mtime"]:
                    try:
                        with open(fpath, "r", encoding="utf-8") as f:
                            content = f.read()
                        current_hash = compute_hash(content)
                    except Exception:
                        continue

                    if prev is None or current_hash != prev["hash"]:
                        now_str = datetime.datetime.now().strftime("%H:%M:%S")
                        print(f"[{now_str}] 📝 偵測到本機存檔修改: {fname} ({len(content):,} 字)")
                        try:
                            base_h = known_cloud_hashes.get(fname, "")
                            upload_file_to_cloud(fname, content, base_hash=base_h)
                            print(f"[{now_str}] 🚀 已自動同步至 Cloudflare D1 雲端！\n")
                            local_state[fname] = {"mtime": mtime, "hash": current_hash}
                            known_cloud_hashes[fname] = current_hash
                        except Exception as e:
                            if "HTTP 409" in str(e):
                                print(f"[{now_str}] ⚠️ 衝突略過：雲端《{fname}》已被他人更新（未覆蓋），請先由瀏覽器確認合併！\n")
                                local_state[fname] = {"mtime": mtime, "hash": current_hash}
                            else:
                                print(f"[{now_str}] ❌ 自動上傳失敗: {e}\n")
                    else:
                        local_state[fname] = {"mtime": mtime, "hash": current_hash}

            if cloud_check_ticks >= cloud_check_threshold:
                cloud_check_ticks = 0
                try:
                    cloud_meta = fetch_cloud_meta()
                    for cid, cinfo in cloud_meta.items():
                        c_author = cinfo.get("author") or ""
                        c_hash = cinfo.get("content_hash") or ""
                        if c_author and c_author != AUTHOR_NAME and c_author != "本機同步":
                            if c_hash and known_cloud_hashes.get(cid) != c_hash:
                                known_cloud_hashes[cid] = c_hash
                                now_str = datetime.datetime.now().strftime("%H:%M:%S")
                                print(f"[{now_str}] 🔔 提示：{c_author} 在雲端更新了《{cid}》（雲端較新，可由瀏覽器確認）")
                except Exception:
                    pass

        except KeyboardInterrupt:
            print("\n👋 監聽器已停止運作。")
            break
        except Exception as e:
            print(f"⚠️ 循環發生未預期錯誤: {e}")
            time.sleep(3)


if __name__ == "__main__":
    main()
