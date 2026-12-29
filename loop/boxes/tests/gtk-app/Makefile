# A small app in C with GTK, built and tested in a workspace of its own (tests/packages.sh) as such a
# project would be: with the address and leak sanitizers, on an X server and a session bus of its own.
CFLAGS = -std=gnu11 -g -O1 -Wall -Wextra -Werror -fsanitize=address,leak -fno-omit-frame-pointer
OUT ?= build
export ASAN_OPTIONS = detect_leaks=1
export LSAN_OPTIONS = suppressions=$(CURDIR)/libraries.supp:print_suppressions=0

all: $(OUT)/app $(OUT)/wrong

$(OUT)/app: app.c
	mkdir -p $(OUT)
	$(CC) $(CFLAGS) -o $@ $< $(shell pkg-config --cflags --libs libadwaita-1)

$(OUT)/wrong: wrong.c
	mkdir -p $(OUT)
	$(CC) $(CFLAGS) -o $@ $<

test: all
	desktop-file-validate org.example.Counter.desktop
	! $(OUT)/wrong 2>$(OUT)/leak.log
	grep -q "LeakSanitizer: detected memory leaks" $(OUT)/leak.log
	! $(OUT)/wrong past 2>$(OUT)/past.log
	grep -q "heap-buffer-overflow" $(OUT)/past.log
	GSK_RENDERER=cairo GTK_A11Y=none dbus-run-session -- xvfb-run -a $(OUT)/app --test

.PHONY: all test
