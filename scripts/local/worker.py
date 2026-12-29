"""Private line-delimited RPC over pipes. Never echo text or audio in errors."""
import json
import sys

if sys.argv[2] == "recognition":
    from recognition import handle
else:
    from translation import handle

print('{"ready":true}', flush=True)
for line in sys.stdin:
    request = json.loads(line)
    try:
        response = {"result": handle(request)}
    except Exception:
        response = {"failed": True}
    print(json.dumps({"id": request["id"], **response}, ensure_ascii=False), flush=True)
