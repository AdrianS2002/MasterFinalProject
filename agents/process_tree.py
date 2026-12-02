"""Stop only a launcher's still-running child and its Windows descendants."""
import os
import subprocess


def stop_tree(process):
    if process.poll() is not None:
        return
    if os.name == "nt":
        # Windows Store Python venv shims can launch an interpreter outside
        # the parent's job object. taskkill follows the actual process tree.
        result = subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"],
                                capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode and process.poll() is None:
            raise RuntimeError(f"Could not stop owned process tree {process.pid}")
    else:
        process.terminate()
    process.wait(timeout=15)
