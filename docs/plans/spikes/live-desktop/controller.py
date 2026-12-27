"""The few calls the probes make to NOCA's computer controller."""

import os
import ssl
import time

import httpx

CRED = os.environ["CRED"]
# The button on page.html, in pixels of the browser window.
BUTTON = {"point": {"space": "capture_px", "x": 170, "y": 180}}
CLICK = [{"action": "click", "target": BUTTON}]


class Controller:
    def __init__(self):
        trust = ssl.create_default_context(cafile=f"{CRED}/cert.pem")
        with open(f"{CRED}/token") as f:
            token = f.read().strip()
        self.http = httpx.Client(
            base_url="https://localhost:18000", verify=trust, timeout=60,
            headers={"Authorization": f"Bearer {token}"},
        )
        for _ in range(60):
            try:
                if self.http.get("/health/live").status_code == 200:
                    break
            except httpx.HTTPError:
                pass
            time.sleep(0.5)
        else:
            raise SystemExit("the controller did not start; see $WORK/log/controller")

    def window(self):
        roots = self.http.get("/accessibility/windows").json()["data"]["roots"]
        return next(r for r in roots if "visual_observe" in r["capabilities"])

    def page(self):
        """What page.html says in its title: clicks, at (when it was last clicked) and y (how far it is scrolled)."""
        words = self.window()["title"].split(" - ")[0].split()
        return {name: float(value) for name, value in (word.split("=") for word in words)}

    def picture(self, **params):
        answer = self.http.get("/screenshot/", params=params)
        answer.raise_for_status()
        return answer.json()["data"]["state"]

    def act(self, state_id, actions):
        return self.http.post("/actions", json={"state_id": state_id, "actions": actions})
