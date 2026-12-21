#define _GNU_SOURCE
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <linux/capability.h>
#include <linux/openat2.h>
#include <linux/securebits.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <errno.h>
#if !defined(__linux__) || !defined(__x86_64__)
#error Linux x86_64 only
#endif
typedef void *scmp_filter_ctx;
struct scmp_arg_cmp { unsigned int arg; int op; uint64_t datum_a; uint64_t datum_b; };
extern scmp_filter_ctx seccomp_init(uint32_t);
extern int seccomp_rule_add(scmp_filter_ctx,uint32_t,int,unsigned int,...);
extern int seccomp_syscall_resolve_name(const char *);
extern int seccomp_load(scmp_filter_ctx);
#define SC_ALLOW 0x7fff0000U
#define SC_EPERM 0x00050001U
#define MAX_BYTES 131072
#define MAX_SCAN (16 * 1024 * 1024)
static void die(const char *m) { dprintf(2,"dsh-plan-cat: %s\n",m); _exit(125); }
static int path_ok(const char *p){
 if(!*p||*p=='/'||strlen(p)>4096)return 0;
 while(*p){while(*p=='/')p++;const char *s=p;while(*p&&*p!='/')p++;size_t n=(size_t)(p-s);if(n==2&&s[0]=='.'&&s[1]=='.')return 0;}
 return 1;
}
static int filesystem_ok(long type){return type==0xEF53L||type==0x794c7630L||type==0x01021994L||type==0x58465342L||type==0x9123683EL;}
static void limit(int r,rlim_t n){struct rlimit l={n,n};if(setrlimit(r,&l))die("cannot set process limit");}
static unsigned line_number(const char *arg) {
 if (!*arg || *arg=='0' || strlen(arg)>8 || strspn(arg,"0123456789")!=strlen(arg)) die("invalid line number");
 return (unsigned)strtoul(arg,NULL,10);
}

/* Recognize only these two repository aliases. Never follow a link or open
 * its contents as a path. The fixed replacement is checked again with the
 * original root descriptor and all original openat2 restrictions. */
static const char *project_path(int root, const char *path, char buf[PATH_MAX]) {
 const char *alias = NULL;
 if (!strncmp(path,".agents/skills/",sizeof(".agents/skills/")-1)) alias="skills";
 if (!strncmp(path,".agents/instructions/",sizeof(".agents/instructions/")-1)) alias="instructions";
 if (!alias) return path;
 struct open_how dir = { .flags=O_PATH|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC,
   .resolve=RESOLVE_BENEATH|RESOLVE_NO_XDEV|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS };
 int fd = (int)syscall(SYS_openat2,root,".agents",&dir,sizeof(dir));
 if (fd < 0) return path;
 char link[64], expected[64];
 ssize_t n = readlinkat(fd,alias,link,sizeof(link));
 close(fd);
 int len = snprintf(expected,sizeof(expected),"../.github/%s",alias);
 if (len < 0 || len >= (int)sizeof(expected) || n != len || memcmp(link,expected,(size_t)len)) return path;
 if (snprintf(buf,PATH_MAX,".github/%s",path+sizeof(".agents/")-1)>=PATH_MAX) die("path too long");
 return buf;
}
int main(int argc,char **argv){
 if((argc!=3 && argc!=5 && argc!=6)||argv[1][0]!='/'||!path_ok(argv[2]))die("usage: cat ABSOLUTE_WORKSPACE RELATIVE_FILE [FIRST LAST | bytes OFFSET COUNT]");
 unsigned first=1, last=UINT_MAX;
 unsigned offset=0, remaining=MAX_SCAN;
 if (argc==6) {
   if (strcmp(argv[3],"bytes")) die("unknown read mode");
   offset=!strcmp(argv[4],"0") ? 0 : line_number(argv[4]);
   remaining=line_number(argv[5]);
   if (remaining>MAX_BYTES || offset>=MAX_SCAN || remaining>MAX_SCAN-offset) die("invalid byte range");
 } else if (argc==5) {
   first=line_number(argv[3]);
   last=line_number(argv[4]);
   if (last<first || last-first>=512) die("expected 1 to 512 lines");
 }
 struct stat out;for(int fd=1;fd<=2;fd++){if(fstat(fd,&out)||(!S_ISFIFO(out.st_mode)&&!S_ISSOCK(out.st_mode)))die("stdout and stderr must be pipes");}
 int root=open(argv[1],O_PATH|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);if(root<0)die("cannot open workspace");
 struct statfs fs;if(fstatfs(root,&fs)||!filesystem_ok(fs.f_type))die("unsupported workspace filesystem");
 struct open_how how={.flags=O_PATH|O_NOFOLLOW|O_CLOEXEC,.resolve=RESOLVE_BENEATH|RESOLVE_NO_XDEV|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS};
 char mapped[PATH_MAX];
 const char *path=project_path(root,argv[2],mapped);
 int pathfd=(int)syscall(SYS_openat2,root,path,&how,sizeof(how));
 if(pathfd<0)die(errno==ENOENT ? "file not found" : "file outside workspace, symbolic link, mount, or unsupported kernel");
 struct stat st;if(fstat(pathfd,&st)||!S_ISREG(st.st_mode))die("only regular files are supported");
 if(st.st_size<0||st.st_size>MAX_SCAN)die("file exceeds 16 MiB scan limit");
 if(argc==3 && st.st_size>MAX_BYTES)die("file exceeds 128 KiB, use sed -n '1,120p' PATH or read_bytes PATH 0 4096");
 char procpath[64];if(snprintf(procpath,sizeof(procpath),"/proc/self/fd/%d",pathfd)>=(int)sizeof(procpath))die("cannot open file");
 int file=open(procpath,O_RDONLY|O_NONBLOCK|O_CLOEXEC);if(file<0)die("cannot read file");
 struct stat verify;if(fstat(file,&verify)||!S_ISREG(verify.st_mode)||verify.st_dev!=st.st_dev||verify.st_ino!=st.st_ino)die("file changed during open");
 /* Seek only on the verified regular file before installing the read-only filter. */
 if (offset && lseek(file,(off_t)offset,SEEK_SET)!=(off_t)offset) die("cannot seek file");
 int in=open("/dev/null",O_RDONLY|O_CLOEXEC);if(in<0||dup2(in,0)<0)die("cannot open input");
 if(file!=3&&dup2(file,3)<0)die("cannot reserve file descriptor");
 if(syscall(SYS_close_range,4U,~0U,0U)!=0){struct rlimit l;if(getrlimit(RLIMIT_NOFILE,&l)||l.rlim_cur==RLIM_INFINITY||l.rlim_cur>1048576)die("cannot close descriptors");for(int fd=4;fd<(int)l.rlim_cur;fd++)close(fd);}
 limit(RLIMIT_CORE,0);limit(RLIMIT_FSIZE,0);limit(RLIMIT_CPU,10);limit(RLIMIT_AS,256ULL*1024*1024);limit(RLIMIT_NOFILE,16);
 if(geteuid()==0&&prctl(PR_SET_SECUREBITS,SECBIT_NOROOT|SECBIT_NOROOT_LOCKED|SECBIT_NO_SETUID_FIXUP|SECBIT_NO_SETUID_FIXUP_LOCKED,0,0,0))die("cannot prevent capability restoration");
 if(prctl(PR_CAP_AMBIENT,PR_CAP_AMBIENT_CLEAR_ALL,0,0,0)&&errno!=EINVAL)die("cannot clear capabilities");
 struct __user_cap_header_struct h={_LINUX_CAPABILITY_VERSION_3,0};struct __user_cap_data_struct d[2]={{0},{0}};
 if(syscall(SYS_capset,&h,d)||prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0))die("cannot drop privileges");
 scmp_filter_ctx c=seccomp_init(SC_EPERM);if(!c)die("seccomp unavailable");
 const char *names[]={"close","exit","exit_group","rt_sigreturn",NULL};
 for(int i=0;names[i];i++){int nr=seccomp_syscall_resolve_name(names[i]);if(nr<0||seccomp_rule_add(c,SC_ALLOW,nr,0))die("cannot install syscall filter");}
 for(int fd=1;fd<=3;fd++){struct scmp_arg_cmp a={0,4,(uint64_t)fd,0};const char *name=fd==3?"read":"write";if(seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name(name),1,a))die("cannot install fd filter");}
 if(seccomp_load(c))die("cannot install syscall filter");
 char buf[8192];
 size_t scanned=0,total=0;
 unsigned line=1;
 while (line<=last && remaining) {
   ssize_t got=read(3,buf,remaining<sizeof(buf) ? remaining : sizeof(buf));
   if (got<0) { if (errno==EINTR) continue; _exit(125); }
   if (!got) break;
   remaining-=(unsigned)got;
   scanned+=(size_t)got;
   if (scanned>(argc==3 ? MAX_BYTES : MAX_SCAN)) _exit(125);
   size_t used=0;
   for (ssize_t i=0;i<got && line<=last;i++) {
     char ch=buf[i];
     if (line>=first) buf[used++]=ch;
     if (ch=='\n') line++;
   }
   total+=used;
   if (total>MAX_BYTES) {
     static const char msg[]="dsh-plan-cat: output exceeds 128 KiB, request fewer lines or use read_bytes PATH 0 4096\n";
     ssize_t ignored=write(2,msg,sizeof(msg)-1);
     (void)ignored;
     _exit(125);
   }
   for (size_t offset=0;offset<used;) {
     ssize_t put=write(1,buf+offset,used-offset);
     if (put<0 && errno==EINTR) continue;
     if (put<=0) _exit(125);
     offset+=(size_t)put;
   }
 }
 _exit(0);
}
