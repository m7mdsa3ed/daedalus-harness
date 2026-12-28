"""Which old pictures the controller refuses to act on. `xdotool` plays the person."""

import subprocess
import time

from controller import CLICK, Controller

c = Controller()
window = c.window()["root_id"]


def look():
    return c.picture(root_id=window, media_type="image/jpeg")["header"]["state_id"]


def click(state):
    answer = c.act(state, CLICK).json()
    if not answer["ok"]:
        return f"refused: {answer['error']['code']}"
    result = answer["data"]["results"][0]
    status = result["execution"]["status"]
    return f"refused: {result['error']['code']}" if status == "refused" else status


def person(*args):
    subprocess.run(["xdotool", *map(str, args)], check=True)
    time.sleep(0.4)


def scroll(button):
    person("mousemove", 900, 700, *["click", button] * 4)


def say(case, result):
    print(f"{case:<52} {result}")


print()
state = look()
say("a fresh picture", click(state))
say("the same picture again, after its own click", click(state))

time.sleep(0.5)  # the first click's count reaches the title a moment later
before = c.page()["clicks"]
state = look()
scroll(5)
assert c.page()["y"] > 0, "the page did not scroll"
result = click(state)
hit = "hit" if c.page()["clicks"] > before else "missed"
say("a person scrolled the page first", f"{result}, and {hit} the button")
scroll(4)

state = look()
active = subprocess.check_output(["xdotool", "getactivewindow"], text=True).strip()
person("windowsize", active, 1500, 800, "windowmove", active, 200, 120)
say("a person moved and resized the window first", click(state))

state = look()
time.sleep(31)
say("a picture 31 seconds old", click(state))
