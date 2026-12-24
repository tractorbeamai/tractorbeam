from pathlib import Path
import subprocess

from rewardkit import criterion


@criterion(description="Every batch returns exactly the forecasts so far and extracts only new texts once")
def scores_and_cost(workspace: Path) -> bool:
    verifier = Path(__file__).with_name("verify.mjs")
    return subprocess.run(["node", verifier, workspace]).returncode == 0
