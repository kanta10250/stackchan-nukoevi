import json
import os
import subprocess


def apply_repo_patch(path, patch_path):
    patch_full_path = os.path.abspath(patch_path)
    if not os.path.isfile(patch_full_path):
        raise RuntimeError(f"Patch file not found: {patch_full_path}")

    command = ["git", "-C", path, "apply"]
    forward = subprocess.run(
        command + ["--check", patch_full_path], capture_output=True, text=True
    )
    if forward.returncode == 0:
        # git apply is atomic by default; do not use --reject or reset local edits.
        subprocess.run(command + [patch_full_path], check=True)
        print(f"Applied patch {patch_full_path} to {path}")
        return

    reverse = subprocess.run(
        command + ["--reverse", "--check", patch_full_path],
        capture_output=True,
        text=True,
    )
    if reverse.returncode == 0:
        print(f"Patch {patch_full_path} is already applied to {path}")
        return

    raise RuntimeError(
        f"Patch {patch_full_path} is incompatible or only partially applied in {path}. "
        "Local changes were not reset. "
        f"Forward check: {forward.stderr.strip()} "
        f"Reverse check: {reverse.stderr.strip()}"
    )


def clone_or_update_repo(
    repo_url, path, ref=None, with_submodules=False, patch_path=None
):
    if not os.path.exists(path):
        subprocess.run(["git", "clone", repo_url, path], check=True)
    else:
        subprocess.run(["git", "-C", path, "fetch"], check=True)

    if ref:
        subprocess.run(["git", "-C", path, "checkout", ref], check=True)

    if with_submodules:
        subprocess.run(
            ["git", "-C", path, "submodule", "update", "--init", "--recursive"],
            check=True,
        )

    if patch_path:
        apply_repo_patch(path, patch_path)


def fetch_dependencies():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    config_path = os.path.join(script_dir, "repos.json")

    with open(config_path) as f:
        repos = json.load(f)

    for repo in repos:
        repo_path = os.path.join(script_dir, repo["path"])
        branch = repo.get("branch")
        with_submodules = repo.get("with_submodules", False)
        patch = repo.get("patch")
        if patch and not os.path.isabs(patch):
            patch = os.path.join(script_dir, patch)
        clone_or_update_repo(repo["url"], repo_path, branch, with_submodules, patch)


if __name__ == "__main__":
    fetch_dependencies()
