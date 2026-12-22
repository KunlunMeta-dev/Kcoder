"""Own org.freedesktop.Notifications on a private E2E session bus."""
import json
from pathlib import Path
import sys

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

INTERFACE = "org.freedesktop.Notifications"
report = Path(sys.argv[1])
ready = Path(sys.argv[2])


class Notifications(dbus.service.Object):
    count = 0

    @dbus.service.method(INTERFACE, in_signature="", out_signature="as")
    def GetCapabilities(self):
        return ["body"]

    @dbus.service.method(INTERFACE, in_signature="", out_signature="ssss")
    def GetServerInformation(self):
        return ("Owned notification fixture", "KCoder", "1", "1.2")

    @dbus.service.method(INTERFACE, in_signature="susssasa{sv}i", out_signature="u")
    def Notify(self, app_name, replaces_id, icon, summary, body, actions, hints, timeout):
        self.count += 1
        expected = body in (
            "A group chat needs you to resolve a decision.",
            "有群聊正在等待你的裁决。",
        )
        pending = report.with_suffix(".pending")
        pending.write_text(json.dumps({
            "count": self.count,
            "fixedTitle": summary == "KCoder Studio",
            "resolveDecisionMessage": expected,
        }))
        pending.replace(report)
        return dbus.UInt32(self.count)

    @dbus.service.method(INTERFACE, in_signature="u", out_signature="")
    def CloseNotification(self, identifier):
        pass


DBusGMainLoop(set_as_default=True)
bus = dbus.SessionBus()
owner = dbus.service.BusName(INTERFACE, bus=bus, do_not_queue=True)
service = Notifications(owner, "/org/freedesktop/Notifications")
ready.write_text("ready\n")
GLib.MainLoop().run()
