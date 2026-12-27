import asyncio
import urllib.error
import urllib.request
import webbrowser

from buildingblocks.decorators import overrides
from buildingblocks.definitions import Consts

from .distributionDeploy_state import distributionDeploy_state


class launchUI_state(distributionDeploy_state):
    """Open the deployed UI URL in the user's default browser."""

    def __init__(self, parent):
        super(launchUI_state, self).__init__(parent)

    @overrides(distributionDeploy_state)
    async def DoWork(self):
        try:
            stateConfig = self.ParentWorkThread.GetStateConfig(self)
            stateConfig = self.resolvedStateConfig(stateConfig)
            actionData = (stateConfig or {}).get(Consts.ACTION_DATA, {}) or {}

            mobilityOnly = self.deploymentValue("MobilityOnly", False)
            url = actionData.get("url", "http://localhost:5173/control")
            if mobilityOnly:
                url = actionData.get("mobilityUrl", "http://localhost:5173/mobility")
            readinessTimeout = float(actionData.get("readinessTimeout", 30.0))
            pollInterval = float(actionData.get("pollInterval", 0.5))
            failOnNotReady = bool(actionData.get("failOnNotReady", False))

            self.info("[{}] waiting up to {:.1f}s for {} ..."
                      .format(type(self).__name__, readinessTimeout, url))

            ready = await self._waitForReady(url, readinessTimeout, pollInterval)
            if ready:
                self.info("[{}] {} is responding".format(
                    type(self).__name__, url))
            else:
                msg = ("[{}] {} did not respond within {:.1f}s"
                       .format(type(self).__name__, url, readinessTimeout))
                if failOnNotReady:
                    self.error(msg)
                    self._success = False
                    return
                self.warn(msg + " -- opening the browser anyway.")

            try:
                opened = webbrowser.open(url, new=2)
            except Exception as e:
                self.warn("[{}] webbrowser.open raised: {}"
                          .format(type(self).__name__, e))
                opened = False

            if opened:
                self.info("[{}] opened {} in default browser"
                          .format(type(self).__name__, url))
            else:
                self.warn("[{}] no browser launched (webbrowser.open returned "
                          "False). UI is still reachable at {}."
                          .format(type(self).__name__, url))

            self._success = True
        except Exception as e:
            self.error("[{}] error: {}".format(type(self).__name__, e))
            self._success = False

    async def _waitForReady(self, url, timeout, interval):
        """Poll `url` until any HTTP response comes back, or timeout elapses."""
        loop = asyncio.get_event_loop()
        deadline = loop.time() + max(0.0, timeout)
        while True:
            ok = await loop.run_in_executor(None, self._probeOnce, url)
            if ok:
                return True
            if loop.time() >= deadline:
                return False
            await asyncio.sleep(max(0.05, interval))

    @staticmethod
    def _probeOnce(url):
        """Return True if the server at `url` is alive.

        Any HTTP response -- including 4xx/5xx -- counts as "alive" because
        it proves the server is bound and accepting connections. Connection
        refused / DNS / socket errors are treated as "not yet ready".
        """
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=2.0):
                return True
        except urllib.error.HTTPError:
            return True
        except (urllib.error.URLError, OSError):
            return False
        except Exception:
            return False
