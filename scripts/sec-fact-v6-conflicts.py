import importlib.util
import json
from pathlib import Path

module_path = Path(__file__).resolve().parent / "sec-fact-architecture-c-v6.py"
spec = importlib.util.spec_from_file_location("sec_fact_v6", module_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
spec_json = json.loads(module.SPEC.read_text(encoding="utf-8"))
components = set()
for item in spec_json["approved"]:
    components.update(item["concept"].split("+"))
result = module.scan(components)
summary = {key: result[key] for key in ("files", "rawBytes", "numericFacts", "distinctIdentities", "conflicts", "scoringFacts", "supabaseFacts", "elapsedSeconds")}
Path(module.os.environ["TEMP"], "sec-fact-v6-conflicts.json").write_text(json.dumps(summary), encoding="utf-8")
print(json.dumps(summary))
