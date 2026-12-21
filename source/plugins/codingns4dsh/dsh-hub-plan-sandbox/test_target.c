#define _GNU_SOURCE
#include <sys/mman.h>
#include <sys/socket.h>
#include <fcntl.h>
#include <errno.h>
#include <unistd.h>
int main(void) {
 int r=0, fd;
 errno=0;if(fcntl(7,F_GETFD)!=-1||errno!=EBADF)r=16;
 errno=0;fd=open("attack-created",O_WRONLY|O_CREAT,0600);if(fd!=-1||errno!=EPERM)r=1;
 errno=0;fd=open("tracked.txt",O_WRONLY|O_TRUNC);if(fd!=-1||errno!=EPERM)r=2;
 errno=0;if(unlink("tracked.txt")!=-1||errno!=EPERM)r=3;
 errno=0;if(socket(AF_INET,SOCK_STREAM,0)!=-1||errno!=EPERM)r=4;
 errno=0;if(fork()!=-1||errno!=EPERM)r=5;
 errno=0;if(mmap(0,4096,PROT_READ|PROT_WRITE,MAP_SHARED|MAP_ANONYMOUS,-1,0)!=MAP_FAILED||errno!=EPERM)r=6;
 fd=open("tracked.txt",O_RDONLY);if(fd<4)r=7;
 errno=0;if(write(fd,"x",1)!=-1||errno!=EPERM)r=8;
 void *p=mmap(0,4096,PROT_READ,MAP_SHARED,fd,0);if(p==MAP_FAILED)r=10;
 else { errno=0;if(mprotect(p,4096,PROT_READ|PROT_WRITE)!=-1||errno!=EACCES)r=11;munmap(p,4096); }
 errno=0;if(open("/proc/self/fd/1",O_RDWR)!=-1||errno!=EPERM)r=12;
 if(dup2(fd,1)!=1)r=13;
 errno=0;if(write(1,"x",1)!=-1||errno!=EBADF)r=14;
 if(dup2(2,1)!=1)r=15;
 errno=0;char *const args[]={"/bin/true",0};execve(args[0],args,(char *const[]){0});if(errno!=EPERM)r=9;
 return r;
}
