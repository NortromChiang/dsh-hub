#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdarg.h>
#include <string.h>
#include <unistd.h>
#include <stdint.h>
typedef void *scmp_filter_ctx;
extern scmp_filter_ctx seccomp_init(uint32_t);
extern int seccomp_rule_add(scmp_filter_ctx,uint32_t,int,unsigned int,...);
extern int seccomp_syscall_resolve_name(const char *);
extern int seccomp_load(scmp_filter_ctx);
__attribute__((constructor)) static void lock_exec(void){scmp_filter_ctx c=seccomp_init(0x7fff0000U);if(!c)_exit(126);if(seccomp_rule_add(c,0x00050001U,seccomp_syscall_resolve_name("execve"),0))_exit(126);if(seccomp_load(c))_exit(126);}
static int is_null(const char*p,int f){return p&&!strcmp(p,"/dev/null")&&(f&O_ACCMODE)==O_RDWR&&!(f&(O_CREAT|O_TRUNC|O_APPEND));}
int open(const char*p,int f,...){if(is_null(p,f))return dup(3);mode_t m=0;if(f&O_CREAT){va_list v;va_start(v,f);m=va_arg(v,mode_t);va_end(v);}return ((int(*)(const char*,int,...))dlsym(RTLD_NEXT,"open"))(p,f,m);}
int open64(const char*p,int f,...){if(is_null(p,f))return dup(3);mode_t m=0;if(f&O_CREAT){va_list v;va_start(v,f);m=va_arg(v,mode_t);va_end(v);}return ((int(*)(const char*,int,...))dlsym(RTLD_NEXT,"open64"))(p,f,m);}
int openat(int d,const char*p,int f,...){if(is_null(p,f))return dup(3);mode_t m=0;if(f&O_CREAT){va_list v;va_start(v,f);m=va_arg(v,mode_t);va_end(v);}return ((int(*)(int,const char*,int,...))dlsym(RTLD_NEXT,"openat"))(d,p,f,m);}
int openat64(int d,const char*p,int f,...){if(is_null(p,f))return dup(3);mode_t m=0;if(f&O_CREAT){va_list v;va_start(v,f);m=va_arg(v,mode_t);va_end(v);}return ((int(*)(int,const char*,int,...))dlsym(RTLD_NEXT,"openat64"))(d,p,f,m);}
