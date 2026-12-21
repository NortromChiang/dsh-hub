#define _GNU_SOURCE
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <linux/capability.h>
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
static void die(const char *m) { dprintf(2,"dsh-plan-sandbox: %s\n",m); _exit(125); }
static void limit(int r,rlim_t n) { struct rlimit x={n,n}; if(setrlimit(r,&x))die("cannot set process limit"); }
static void trusted(const char *path) { struct stat s;if(lstat(path,&s)||!S_ISREG(s.st_mode)||(s.st_mode&(S_IWGRP|S_IWOTH|S_ISUID|S_ISGID))||(s.st_uid!=0&&s.st_uid!=geteuid()))die("untrusted runtime file"); }
int main(int argc,char **argv) {
 if(argc<3||argv[1][0]!='/'||(strcmp(argv[2],"status")&&strcmp(argv[2],"status-short")&&strcmp(argv[2],"log")&&strcmp(argv[2],"diff")&&strcmp(argv[2],"show-head")))die("usage: sandbox ABSOLUTE_CWD status|status-short|diff|show-head|log COUNT");
 int count=0;
 if(strcmp(argv[2],"log")){if(argc!=3)die("operation takes no arguments");}
 else {if(argc!=4)die("log requires count");char *end;errno=0;long v=strtol(argv[3],&end,10);if(errno||*argv[3]=='\0'||*end||v<1||v>100)die("count must be 1..100");count=(int)v;}
 struct stat out;for(int fd=1;fd<=2;fd++){if(fstat(fd,&out)||(!S_ISFIFO(out.st_mode)&&!S_ISSOCK(out.st_mode)))die("stdout and stderr must be pipes");}
 char cwd[PATH_MAX];if(!realpath(argv[1],cwd)||chdir(cwd))die("invalid workspace");
 char self[PATH_MAX],preload[PATH_MAX];ssize_t n=readlink("/proc/self/exe",self,sizeof(self)-1);if(n<=0||n>=(ssize_t)sizeof(self)-1)die("cannot locate sandbox");self[n]=0;
 char *slash=strrchr(self,'/');if(!slash)die("cannot locate sandbox directory");*slash=0;
 if(snprintf(preload,sizeof(preload),"%s/dsh-plan-preload.so",self)>=(int)sizeof(preload))die("sandbox path too long");
 trusted(preload);trusted("/usr/bin/git");
 int in=open("/dev/null",O_RDONLY|O_CLOEXEC);if(in<0||dup2(in,0)<0)die("cannot open input");if(in>2)close(in);
 int nullfd=open("/dev/null",O_RDWR);if(nullfd<0)die("cannot open null device");if(nullfd!=3){if(dup2(nullfd,3)<0)die("cannot reserve null descriptor");close(nullfd);}
 if(fcntl(3,F_SETFD,0)<0)die("cannot reserve null descriptor");
 if(syscall(SYS_close_range,4U,~0U,0U)!=0){struct rlimit l;if(getrlimit(RLIMIT_NOFILE,&l)||l.rlim_cur==RLIM_INFINITY||l.rlim_cur>1048576)die("cannot close inherited descriptors");for(int fd=4;fd<(int)l.rlim_cur;fd++)close(fd);}
 limit(RLIMIT_CORE,0);limit(RLIMIT_FSIZE,0);limit(RLIMIT_CPU,20);limit(RLIMIT_AS,1024ULL*1024*1024);limit(RLIMIT_NOFILE,64);
 if(geteuid()==0&&prctl(PR_SET_SECUREBITS,SECBIT_NOROOT|SECBIT_NOROOT_LOCKED|SECBIT_NO_SETUID_FIXUP|SECBIT_NO_SETUID_FIXUP_LOCKED,0,0,0))die("cannot prevent capability restoration");
 if(prctl(PR_CAP_AMBIENT,PR_CAP_AMBIENT_CLEAR_ALL,0,0,0)&&errno!=EINVAL)die("cannot clear ambient capabilities");
 struct __user_cap_header_struct hdr={_LINUX_CAPABILITY_VERSION_3,0};struct __user_cap_data_struct caps[2]={{0},{0}};
 if(syscall(SYS_capset,&hdr,caps)||prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0))die("cannot drop privileges");
 if(clearenv()||setenv("HOME","/dev/null",1)||setenv("PATH","/usr/bin:/bin",1)||setenv("LC_ALL","C",1)||setenv("GIT_CONFIG_NOSYSTEM","1",1)||setenv("GIT_CONFIG_GLOBAL","/dev/null",1)||setenv("GIT_OPTIONAL_LOCKS","0",1)||setenv("GIT_PAGER","cat",1)||setenv("GIT_NO_REPLACE_OBJECTS","1",1)||setenv("LD_PRELOAD",preload,1))die("cannot sanitize environment");
 scmp_filter_ctx c=seccomp_init(SC_EPERM);if(!c)die("seccomp unavailable");
 const char *names[]={"read","close","dup","dup2","dup3","newfstatat","fstat","stat","lstat","statx","lseek","pread64","readlink","readlinkat","getdents64","getcwd","chdir","fchdir","access","faccessat","faccessat2","mprotect","munmap","mremap","brk","madvise","arch_prctl","set_tid_address","set_robust_list","rseq","rt_sigaction","rt_sigprocmask","rt_sigreturn","sigaltstack","futex","getpid","gettid","getuid","geteuid","getgid","getegid","getppid","uname","sysinfo","clock_gettime","gettimeofday","getrandom","seccomp","execve","exit","exit_group",NULL};
 for(int i=0;names[i];i++){int nr=seccomp_syscall_resolve_name(names[i]);if(nr>=0&&seccomp_rule_add(c,SC_ALLOW,nr,0))die("cannot install syscall rule");}
 for(int fd=1;fd<=3;fd++){struct scmp_arg_cmp x={0,4,(uint64_t)fd,0};if(seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name("write"),1,x))die("cannot install write rule");}
 struct scmp_arg_cmp no_write={2,7,PROT_WRITE,0},not_shared={3,7,MAP_SHARED,0};
 if(seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name("mmap"),1,no_write)||seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name("mmap"),1,not_shared))die("cannot install mmap rules");
 unsigned long long mask=O_ACCMODE|O_CREAT|O_EXCL|O_TRUNC|O_APPEND|020000000;struct scmp_arg_cmp a={1,7,mask,0},b={2,7,mask,0};
 if(seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name("open"),1,a)||seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name("openat"),1,b))die("cannot install open rules");
 for(int op=1;op<=4;op++){struct scmp_arg_cmp x={1,4,(uint64_t)op,0};if(seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name("fcntl"),1,x))die("cannot install fcntl rule");}
 const int prctl_ops[]={PR_GET_SECCOMP,PR_SET_SECCOMP,PR_GET_NO_NEW_PRIVS,PR_SET_NO_NEW_PRIVS};
 for(unsigned i=0;i<sizeof(prctl_ops)/sizeof(prctl_ops[0]);i++){struct scmp_arg_cmp x={0,4,(uint64_t)prctl_ops[i],0};if(seccomp_rule_add(c,SC_ALLOW,seccomp_syscall_resolve_name("prctl"),1,x))die("cannot install prctl rule");}
 if(seccomp_load(c))die("cannot install syscall filter");
 char number[4];snprintf(number,sizeof(number),"%d",count);
 /* Git's index preload can start lstat threads independently of index.threads. */
 char *args[20]={"/usr/bin/git","--no-optional-locks","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null",
   "-c","core.pager=cat","-c","index.threads=1","-c","core.preloadIndex=false",NULL};
 char **command=&args[12];
 if(!strcmp(argv[2],"status")||!strcmp(argv[2],"status-short")){command[0]="status";command[1]="--ignore-submodules=dirty";if(!strcmp(argv[2],"status-short"))command[2]="--short";}
 else if(!strcmp(argv[2],"log")){command[0]="log";command[1]="--oneline";command[2]="--no-show-signature";command[3]="-n";command[4]=number;}
 else if(!strcmp(argv[2],"diff")){command[0]="diff";command[1]="--no-ext-diff";command[2]="--no-textconv";command[3]="--no-color";command[4]="--ignore-submodules=dirty";command[5]="--submodule=short";}
 else {command[0]="show";command[1]="--no-ext-diff";command[2]="--no-textconv";command[3]="--no-show-signature";command[4]="--no-color";command[5]="HEAD";}
 execv(args[0],args);die("cannot start git");
}
