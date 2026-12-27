"""How long one picture and one action take."""

import statistics
import time

from controller import BUTTON, CLICK, Controller

c = Controller()
window = c.window()["root_id"]


def show(name, times, note=""):
    times = sorted(times)
    p90 = times[int(len(times) * 0.9)]
    print(f"{name:<44} median {statistics.median(times):6.1f} ms   p90 {p90:6.1f} ms   {note}")


def clock(run):
    start = time.perf_counter()
    answer = run()
    return (time.perf_counter() - start) * 1000, answer


show("an empty request", [clock(lambda: c.http.get("/health/live"))[0] for _ in range(25)])

for media in ("image/png", "image/jpeg"):
    runs = [clock(lambda: c.picture(media_type=media)) for _ in range(25)]
    image, shape = runs[-1][1]["image"], runs[-1][1]["geometry"]
    size = f"{shape['image_width_px']}x{shape['image_height_px']}, {image['decoded_bytes'] // 1024} KB"
    show(f"a picture of the whole screen, {media[6:]}", [r[0] for r in runs], size)

focused = {"focused": True}
batches = {
    "one click, and the next picture": CLICK,
    "one key, and the next picture": [{"action": "key_press", "target": focused, "key": "tab"}],
    "click, type and a key, and the next picture": [
        *CLICK,
        {"action": "type_text", "target": focused, "text": "hello from the probe"},
        {"action": "key_press", "target": focused, "key": "tab"},
    ],
    "a move that changes nothing on screen": [{"action": "move_pointer", "target": BUTTON}],
}
for name, actions in batches.items():
    times = []
    for _ in range(12):
        state = c.picture(root_id=window)["header"]["state_id"]
        ms, answer = clock(lambda: c.act(state, actions))
        data = answer.json()["data"]
        assert all(r["execution"]["status"] == "dispatched" for r in data["results"]), data
        times.append(ms)
    show(name, times)

times = []
for _ in range(12):
    state = c.picture(root_id=window, media_type="image/jpeg")["header"]["state_id"]
    before = c.page()["clicks"]
    sent = time.time() * 1000
    c.act(state, CLICK).raise_for_status()
    time.sleep(0.25)
    page = c.page()
    assert page["clicks"] == before + 1, "a click did not land"
    times.append(page["at"] - sent)
show("from the request to the page being clicked", times)
