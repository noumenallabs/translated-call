"""Private line-delimited RPC over pipes. Never echo text or audio in errors."""
import json
import sys

import psutil

if sys.argv[2] == "recognition":
    from recognition import handle
elif sys.argv[2] == "voice":
    from voice import handle
else:
    from translation import handle

process = psutil.Process()


def usage():
    cpu = process.cpu_times()
    return {"memory": process.memory_info().rss, "cpuSeconds": cpu.user + cpu.system}


print(json.dumps({"ready": True, "usage": usage()}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    try:
        response = {"result": handle(request)}
    except Exception as err:
        # Expose only the exception class name (never message text, which could hold words or paths).
        response = {"failed": True, "error": type(err).__name__}
    print(json.dumps({"id": request["id"], "usage": usage(), **response}, ensure_ascii=False), flush=True)
