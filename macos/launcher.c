/* Entry point of the macOS menu bar app.
 * bin/python re-executes as Python.app, which puts a rocket icon in the Dock.
 * This binary stays inside the .app and embeds Python, so LSUIElement applies.
 */
#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <dirent.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int parent_dir(char *path) {
    char *slash = strrchr(path, '/');
    if (slash == NULL || slash == path) {
        return -1;
    }
    *slash = '\0';
    return 0;
}

static int read_first_line(const char *path, char *out, size_t outlen) {
    FILE *file = fopen(path, "r");
    if (file == NULL) {
        return -1;
    }
    if (fgets(out, (int)outlen, file) == NULL) {
        fclose(file);
        return -1;
    }
    fclose(file);
    size_t n = strlen(out);
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r' || out[n - 1] == ' ')) {
        out[--n] = '\0';
    }
    return n > 0 ? 0 : -1;
}

static int find_site_packages(const char *macos_dir, char *out, size_t outlen) {
    char libdir[4096];
    snprintf(libdir, sizeof libdir, "%s/.venv/lib", macos_dir);
    DIR *dir = opendir(libdir);
    if (dir == NULL) {
        return -1;
    }
    struct dirent *ent;
    int found = -1;
    while ((ent = readdir(dir)) != NULL) {
        if (strncmp(ent->d_name, "python3.", 8) != 0) {
            continue;
        }
        snprintf(out, outlen, "%s/%s/site-packages", libdir, ent->d_name);
        if (access(out, R_OK) == 0) {
            found = 0;
            break;
        }
    }
    closedir(dir);
    return found;
}

int main(void) {
    char exe[4096];
    uint32_t size = sizeof exe;
    if (_NSGetExecutablePath(exe, &size) != 0) {
        fprintf(stderr, "Could not determine the executable path\n");
        return 1;
    }
    char resolved[4096];
    if (realpath(exe, resolved) == NULL) {
        perror("realpath");
        return 1;
    }

    char macos_dir[4096];
    snprintf(macos_dir, sizeof macos_dir, "%s", resolved);
    /* MacOS / Contents / App.app / macos */
    for (int i = 0; i < 4; i++) {
        if (parent_dir(macos_dir) != 0) {
            fprintf(stderr, "Invalid app bundle path: %s\n", resolved);
            return 1;
        }
    }

    char script[4096];
    snprintf(script, sizeof script, "%s/tray.py", macos_dir);
    if (access(script, R_OK) != 0) {
        fprintf(stderr, "tray.py not found: %s\n", script);
        return 1;
    }

    char home_file[4096];
    snprintf(home_file, sizeof home_file, "%s/.venv/python-home.txt", macos_dir);
    char python_home[4096];
    if (read_first_line(home_file, python_home, sizeof python_home) != 0) {
        fprintf(stderr, "Could not read the Python home: %s\nRun macos/install-startup.sh first.\n", home_file);
        return 1;
    }

    char site_packages[4096];
    if (find_site_packages(macos_dir, site_packages, sizeof site_packages) != 0) {
        fprintf(stderr, "Virtual environment site-packages not found: %s/.venv\n", macos_dir);
        return 1;
    }

    if (setenv("PYTHONHOME", python_home, 1) != 0 ||
        setenv("PYTHONPATH", site_packages, 1) != 0 ||
        setenv("PYTHONUNBUFFERED", "1", 1) != 0 ||
        setenv("PYTHONNOUSERSITE", "1", 1) != 0) {
        perror("setenv");
        return 1;
    }

    char *args[] = {resolved, script, NULL};
    return Py_BytesMain(2, args);
}
