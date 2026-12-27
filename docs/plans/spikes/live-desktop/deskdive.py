"""Asks DeskDive's MCP server to click a small window, and changes the window between its picture and its
click. For docs/plans/live-desktop.md. deskdive.sh sets it up on a virtual screen with no network."""

import json
import statistics
import subprocess
import sys
import threading
import time
import tkinter as tk

ROW = 60
scroll = 0
clicks = []

root = tk.Tk()
root.geometry("800x600+100+100")
canvas = tk.Canvas(root, bg="white", highlightthickness=0)
canvas.pack(fill="both", expand=True)


def name_at(y):
    return ("Open", "Delete", "Share")[(y + scroll) // ROW % 3]


def draw(rows=0):
    global scroll
    scroll = rows * ROW
    canvas.delete("all")
    for top in range(0, 600, ROW):
        color = {"Open": "#2563eb", "Delete": "#dc2626", "Share": "#16a34a"}[name_at(top)]
        canvas.create_rectangle(40, top + 10, 360, top + ROW - 10, fill=color)
        canvas.create_text(200, top + ROW // 2, text=name_at(top), fill="white", font=("Helvetica", 16))


def clicked(event):
    clicks.append((time.monotonic(), name_at(event.y)))
    # Something has to change, or DeskDive pauses itself after three clicks: "no_progress".
    canvas.create_rectangle(400, 0, 800, 600, fill=f"#{len(clicks) * 5003 % 4096:03x}", outline="")


canvas.bind("<Button-1>", clicked)


def ui(change):
    done = threading.Event()
    root.after(0, lambda: (change(), root.update_idletasks(), done.set()))
    done.wait()
    time.sleep(0.2)


class DeskDive:
    def __init__(self, binary):
        command = [binary, "mcp", "--headless", "--session", "x11"]
        self.child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.id = 0
        hello = {"protocolVersion": "2025-06-18", "clientInfo": {"name": "probe", "version": "1"}, "capabilities": {}}
        self.server = self.ask("initialize", hello)["result"]["serverInfo"]

    def ask(self, method, params):
        self.id += 1
        self.child.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.id, "method": method, "params": params}) + "\n")
        self.child.stdin.flush()
        return json.loads(self.child.stdout.readline())

    def tool(self, name, **arguments):
        reply = self.ask("tools/call", {"name": name, "arguments": arguments})
        if "error" in reply:
            return {"status": "error", "reason": reply["error"]["message"]}
        return json.loads(reply["result"]["content"][0]["text"])

    def look(self):
        reply = self.tool("desktop_observe")
        if "envelope" not in reply:
            raise RuntimeError(f"{reply} {self.tool('session_status')}")
        # Where the first row is now. It says Open until the list moves by one row, then Delete.
        self.point = {"x": 300 / 1920, "y": (root.winfo_rooty() + ROW // 2) / 1080}
        return reply["envelope"]

    def click(self, envelope):
        click = {"click": {"target": {"point": self.point}, "button": "left", "count": 1}}
        return self.tool("desktop_act", envelope=envelope, action=click, post_action="client_managed")


def outcome(before, reply):
    time.sleep(0.15)
    hit = [name for _, name in clicks[before:]]
    said = reply["status"] + (f" ({reply['reason']})" if reply.get("reason") else "")
    return f"{said}, the window got: {', '.join(hit) or 'nothing'}"


def probe():
    time.sleep(1)
    ui(draw)
    dive = DeskDive(sys.argv[1])
    print(f"{dive.server['name']} {dive.server['version']}")

    looks, lands, replies = [], [], []
    for _ in range(15):
        at = time.monotonic()
        envelope = dive.look()
        looks.append(time.monotonic() - at)
        before, at = len(clicks), time.monotonic()
        dive.click(envelope)
        replies.append(time.monotonic() - at)
        time.sleep(0.1)
        lands.append(clicks[before][0] - at)
    for name, times in (("a picture", looks), ("request to click", lands), ("request to answer", replies)):
        print(f"{name}: {1000 * statistics.median(times):.0f} ms (median of 15)")

    for round_ in range(5):
        ui(draw)
        envelope, before = dive.look(), len(clicks)
        ui(lambda: draw(1))
        print(f"the list moved after the picture, aimed at Open: {outcome(before, dive.click(envelope))}")
    ui(draw)

    envelope, before = dive.look(), len(clicks)
    ui(lambda: root.geometry("800x600+100+40"))
    print(f"the window moved up by one row, aimed at Open: {outcome(before, dive.click(envelope))}")
    ui(lambda: root.geometry("800x600+100+100"))

    old = dive.look()
    dive.look()
    print(f"a click that names the picture before the newest: {outcome(len(clicks), dive.click(old))}")
    dive.child.stdin.close()
    root.after(0, root.destroy)


threading.Thread(target=probe, daemon=True).start()
root.mainloop()
