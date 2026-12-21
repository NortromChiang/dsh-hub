CC ?= cc
CFLAGS = -O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2
LDFLAGS = -Wl,-z,relro,-z,now
all: dsh-plan-sandbox dsh-plan-preload.so dsh-plan-cat
dsh-plan-sandbox: launcher.c
	$(CC) $(CFLAGS) $< -o $@ $(LDFLAGS) -Wl,-l:libseccomp.so.2
dsh-plan-preload.so: preload.c
	$(CC) $(CFLAGS) -fPIC -shared $< -o $@ $(LDFLAGS) -ldl -Wl,-l:libseccomp.so.2
dsh-plan-cat: dsh-plan-cat.c
	$(CC) $(CFLAGS) $< -o $@ $(LDFLAGS) -Wl,-l:libseccomp.so.2
.PHONY: all
