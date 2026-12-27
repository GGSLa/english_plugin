"""Download the four wordbook source files and merge them into one wordlist.

The sources are plain UTF-8 text lists, one entry per line. Some lists contain
lines like "#A" (a hash followed by a letter) that are search indexes rather
than words; those lines are treated as section markers and regenerated in the
merged output, which keeps the same "#A" ... "#Z" index style.

The wordlist is used to check single words only, so entries containing
whitespace (phrases such as "according to") are skipped.
"""

import urllib.parse
import urllib.request
from pathlib import Path

BASE_URL = 'https://raw.githubusercontent.com/blueweiwei/wordbook-llyc/main/'
SOURCES = [
    'dict/txt/六级词汇正序版.txt',
    'dict/txt/初中英语大纲词汇.txt',
    'dict/txt/四级新大纲词汇表.txt',
    'dict/list/高考英语大纲词汇.txt',
]

HERE = Path(__file__).resolve().parent
DOWNLOAD_DIR = HERE / 'wordlists'
OUTPUT_FILE = HERE / 'merged_wordlist.txt'


def download(relative_path: str, destination: Path) -> None:
    url = urllib.parse.quote(BASE_URL + relative_path, safe=':/')
    request = urllib.request.Request(url, headers={'User-Agent': 'wordlist-merger/1.0'})
    with urllib.request.urlopen(request, timeout=60) as response:
        data = response.read()
    destination.write_bytes(data)


def is_index_line(line: str) -> bool:
    return len(line) == 2 and line[0] == '#' and line[1].isascii() and line[1].isalpha()


def main() -> None:
    DOWNLOAD_DIR.mkdir(exist_ok=True)

    words = set()
    phrases = 0
    for relative_path in SOURCES:
        destination = DOWNLOAD_DIR / Path(relative_path).name
        download(relative_path, destination)
        text = destination.read_text(encoding='utf-8-sig')
        entries = 0
        indexes = 0
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            if is_index_line(line):
                indexes += 1
                continue
            if any(char.isspace() for char in line):
                phrases += 1
                continue
            words.add(line)
            entries += 1
        print(f'{destination.name}: {entries} word lines, {indexes} index lines')

    groups: dict[str, list[str]] = {}
    extras: list[str] = []
    for word in sorted(words, key=lambda item: (item.lower(), item)):
        first = word[0]
        if first.isascii() and first.isalpha():
            groups.setdefault(first.upper(), []).append(word)
        else:
            extras.append(word)

    lines: list[str] = []
    for letter in sorted(groups):
        lines.append(f'#{letter}')
        lines.extend(groups[letter])
    lines.extend(extras)

    OUTPUT_FILE.write_text('\n'.join(lines) + '\n', encoding='utf-8', newline='\n')
    print(f'merged: {len(words)} unique entries -> {OUTPUT_FILE.name}')
    print(f'sections: {len(groups)}; non-letter entries: {len(extras)}')
    print(f'skipped phrases: {phrases}')


if __name__ == '__main__':
    main()
