import json, subprocess, sys, pathlib
root = pathlib.Path(__file__).parent
seed = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8')
out = subprocess.run(
    [str(root.parent / 'node_modules/.bin/esbuild'), str(root / 'main.js'), '--bundle', '--minify', '--format=iife',
     '--target=es2020', f'--define:__SEED__={json.dumps(seed)}', '--legal-comments=none'],
    capture_output=True, text=True)
if out.returncode:
    print(out.stderr); sys.exit(1)
js = out.stdout.replace('</script', '<\\/script')
html = (root / 'shell.html').read_text(encoding='utf-8').replace('<script>/*APP*/</script>', '<script>' + js + '</script>')
dest = root.parent / 'Folio.html'
dest.write_text(html, encoding='utf-8')
print('built', dest, len(html) // 1024, 'KB')
